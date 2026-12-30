// The tool table: every tool declares a purpose and a bound of at most MAX_TOOL_BOUND,
// a call makes at most its bound in client calls (counted by the fakes), tools/list lists only the
// registered tools a caller's kind sees, and each registered tool against fakes of its clients:
// what it sends, with which claims, and what it answers.
import { YOUR_GUESS } from "../src/tools/still-to-say.ts";
import { describe, expect, it } from "vitest";
import { MAX_TOOL_BOUND } from "../src/routes.ts";
import { MAX_IMAGES } from "../src/tools/image-kit.ts";
import {
  AGENT_TOOLS,
  ALL_TOOLS,
  CONNECTOR_TOOLS,
  PLUGIN_TOOLS,
  SUPERVISOR_TOOLS,
  VIEW_TOOLS,
} from "../src/tools/tools.ts";
import { endsAsking } from "../src/tools/asks-kit.ts";
import { type Tool, named, object } from "../src/tools/tool.ts";
import { ASKED } from "./asked.ts";
import type * as Account from "@githost/auth/account";
import type { CodeActions, CodeDiffFile } from "@githost/engine/contract";
import type * as Agents from "@githost/auth/agents";
import type * as Budget from "@githost/auth/budget";
import { CREDENTIAL_FIXTURES } from "@githost/auth/fixtures/credential";
import type * as Goal from "@githost/auth/goal";
import type * as Session from "@githost/auth/session";
import type * as StopWalk from "@githost/auth/stop-walk";
import type * as Commits from "@githost/repo/commits";
import type * as Inbox from "@githost/repo/inbox";
import type * as Keys from "@githost/repo/keys";
import type * as Issues from "@githost/repo/issues";
import type * as Merge from "@githost/repo/merge";
import type * as MergeQueue from "@githost/repo/merge-queue";
import type * as Overlaps from "@githost/repo/overlaps";
import type * as Projects from "@githost/repo/projects";
import type * as PushHooks from "@githost/repo/pushhooks";
import type { CodeAnswered, Refused } from "@githost/repo/packs";
import * as Pulls from "@githost/repo/pulls";
import type * as Reads from "@githost/repo/reads";
import type * as Refs from "@githost/repo/refs";
import type * as Repo from "@githost/repo/repo";
import type * as Spend from "@githost/repo/spend";
import type * as Said from "@githost/repo/said";
import type * as Tenant from "@githost/repo/tenant";
import type * as Watches from "@githost/repo/watches";
import { parseDelivery } from "../../../plugins/githost/hooks/register.ts";
import {
  AGENT,
  claimAt,
  DIRECTORY,
  NO_CONTENT,
  fakeWorld,
  PERSON,
  type Answer,
  type Sent,
} from "./fakes.ts";
import { PROPOSAL } from "./proposal.ts";
import { at, callTool, rpc } from "./rpc.ts";
import { reads } from "@githost/directory/read";
import { DEFAULT_RUNS_ON } from "@githost/lib/agent-model";
import type { Principal } from "@githost/lib/claims";
import { around, aroundView } from "../src/tools/around-kit.ts";
import { matchRoute } from "../../repo/src/route-guard.ts";
import { OBJECT_ROUTES, SERVICE_ROUTES } from "../../repo/src/routes.ts";
import { ACCOUNT_ROUTES } from "../../auth/src/routes.ts";

/** The readable read when every owner answered. */
const ALL_READ = { asOf: 0, unread: { names: [], ids: [] } };

/** Each route table mcp calls, by the fakes' name for it, and who opens its claims. */
const CALLED: Readonly<
  Record<
    string,
    {
      readonly opens: "repo" | "auth";
      readonly routes: typeof SERVICE_ROUTES;
    }
  >
> = {
  repo: { opens: "repo", routes: OBJECT_ROUTES["RepoDomain"] ?? [] },
  tenant: { opens: "repo", routes: OBJECT_ROUTES["TenantDomain"] ?? [] },
  inbox: { opens: "repo", routes: OBJECT_ROUTES["InboxDomain"] ?? [] },
  project: { opens: "repo", routes: OBJECT_ROUTES["ProjectDomain"] ?? [] },
  reads: { opens: "repo", routes: SERVICE_ROUTES },
  account: { opens: "auth", routes: ACCOUNT_ROUTES },
};

/**
 * Which of `calls` the route they reach would refuse for their claim's purpose, and the purposes
 * checked: the fakes answer whatever the claim.
 */
async function refusedOf(
  tool: string,
  calls: readonly Sent[],
): Promise<{ readonly refused: string[]; readonly checked: Set<string> }> {
  const refused: string[] = [];
  const checked = new Set<string>();
  for (const c of calls) {
    const called = CALLED[c.to];
    if (called === undefined) continue;
    const { purpose } = await claimAt(c, called.opens);
    const [path = ""] = c.path.split("?");
    const { route } = matchRoute(called.routes, c.method, path);
    checked.add(c.to);
    if (
      !route.accepts.some(
        (a) =>
          a.kind === "service" &&
          a.iss.includes("mcp") &&
          a.purpose === purpose,
      )
    )
      refused.push(`${tool}: ${route.method} ${route.path} as ${purpose}`);
  }
  return { refused, checked };
}

/** Arguments each registered tool can run with. */
const VALID_ARGS: Readonly<Record<string, Readonly<Record<string, unknown>>>> =
  {
    repos: { limit: 30 },
    create_repository: { name: "atlas", owner: "hubot" },
    // A #7 alone: the goal's repository's, so every call it may make.
    status: { text: "Moving the carriers (#7)" },
    statuses: { agent: "mona/scout" },
    timeline: {},
    remove_status: { id: 4, agent: "mona/scout", repo: "mona/kiosk" },
    projects: { owner: "mona" },
    project_view: { owner: "mona", number: 1, view: 1 },
    project_archived: { owner: "mona", number: 1, query: "plan" },
    project_add_item: {
      owner: "mona",
      number: 1,
      repo: "mona/kiosk",
      issue: 7,
    },
    project_set_item: {
      owner: "mona",
      number: 1,
      item: 3,
      values: { Status: "Done", Points: 3 },
    },
    project_add_field: {
      owner: "mona",
      number: 1,
      name: "Target date",
      type: "date",
    },
    project_change_field: {
      owner: "mona",
      number: 1,
      field: "Status",
      options: ["Todo", "Done"],
    },
    project_save_view: {
      owner: "mona",
      number: 1,
      view: 1,
      layout: "board",
      group_by: "Status",
      sort: [{ field: "Points", direction: "desc" }],
      slice_by: null,
      sums: { fields: ["Points"], count: true },
      after: 0,
    },
    project_status_updates: { owner: "mona", number: 1, limit: 5 },
    project_save_status_update: {
      owner: "mona",
      number: 1,
      status: "AT_RISK",
      target: "2027-01-15",
      body: "The ferry slip is late.",
    },
    notifications: { reason: "watch", all: true },
    read_notification: { id: "7" },
    ack_delivery: { id: "0123456789ab" },
    take_delivery: {},
    waiting_delivery: {},
    recheck_deliveries: {},
    send: { to: ["hubot", "mona/scout"], text: "the build is green" },
    receipts: { messages: [{ to: "mona/scout", id: "m-1" }] },
    whoami: {},
    report_usage: { session: "0123456789abcdef0123", turns: [] },
    begin_session: {
      native_id: "5f0c7a52-1e2b-4c3d-8e9f-0a1b2c3d4e5f",
      machine_id: "0b5e2a4c-6f1d-4e8a",
      machine_name: "laptop",
    },
    come_back: {
      native_id: "5f0c7a52-1e2b-4c3d-8e9f-0a1b2c3d4e5f",
      machine_id: "0b5e2a4c-6f1d-4e8a",
      machine_name: "laptop",
      typed_ago: 1200,
    },
    end_session: { session: "0123456789abcdef0123", how: "away" },
    append_transcript: { session: "0123456789abcdef0123", offset: 0, text: "" },
    append_picture: {
      session: "0123456789abcdef0123",
      picture: "ab".repeat(32),
      content_base64: "iVBORw0KGgo=",
      yes: "ab12",
    },
    append_subagent: {
      session: "0123456789abcdef0123",
      call: "toolu_01",
      state: "finished",
      text: "{}\n",
      yes: "ab12",
    },
    status_since: {},
    turn_end: {},
    turn_rest: { version: 1, as: "idle" },
    keep_timers: { process: "p1", timers: [] },
    carry_question: { take: "0123456789abcdef0123" },
    questions: { agent: "scout" },
    watches: {},
    watch: { repo: "mona/kiosk", id: "agents", paths: ["**/AGENTS.md"] },
    unwatch: { repo: "mona/kiosk", id: "agents" },
    issues: { repo: "mona/kiosk", assignee: "hubot", labels: ["bug"] },
    issue: { repo: "mona/kiosk", number: 7 },
    open_issue: { repo: "mona/kiosk", title: "Flaky", assignees: ["hubot"] },
    update_issue: { repo: "mona/kiosk", number: 7, state: "closed" },
    comment: { repo: "mona/kiosk", number: 7, markdown: "on it" },
    edit_comment: { repo: "mona/kiosk", comment: 9, markdown: "done" },
    delete_comment: { repo: "mona/kiosk", comment: 9 },
    history: { repo: "mona/kiosk", thing: "comment/9" },
    pull_request: { repo: "mona/kiosk", number: 7 },
    open_pull_request: {
      repo: "mona/kiosk",
      head: "hubot:fix",
      base: "main",
      title: "Fix",
    },
    update_pull_request: { repo: "mona/kiosk", number: 7, base: "next" },
    review_pull_request: {
      repo: "mona/kiosk",
      number: 7,
      event: "APPROVE",
      commit_id: "a".repeat(40),
      base: "main",
    },
    merge_pull_request: { repo: "mona/kiosk", number: 7, sha: "a".repeat(40) },
    cancel_merge: { repo: "mona/kiosk", number: 7 },
    // Changed and started, so it's read, written, asked where it runs and pressed; the bound's most.
    propose_program: { proposal: PROPOSAL.id, budget_usd: 5, start: true },
    start_agent: {
      agent: "scout",
      goal: { repo: "mona/kiosk", number: 7 },
      message: "go",
    },
    agents: {},
    agent: { agent: "mona/scout" },
    set_goal: { agent: "scout", goal: null },
    set_bio: { agent: "scout", bio: "Keeps clones fast." },
    goal_done: { evidence: [{ kind: "pull_request", ref: "mona/kiosk#8" }] },
    answer_goal: { agent: "scout", answer: "not_yet", reason: "It's slow." },
    cancel_session: { agent: "scout" },
    suspend_agent: { agent: "scout", reason: "looping" },
    unsuspend_agent: { agent: "scout" },
    remove_folder: { agent: "scout", path: "program/.git" },
    set_access: {
      agent: "scout",
      repository: "mona/kiosk",
      role: "triage",
      may_start: false,
    },
    renew_agent: { agent: "scout" },
    retire_agent: { agent: "scout" },
    reassign: { agent: "scout", to: "mona/lookout" },
    transcript: { agent: "scout" },
    budget: { agent: "scout" },
    fund: { agent: "scout", amount_usd: 2 },
    set_budget: { agent: "scout", budget_usd: 3, was_usd: 5 },
    read_file: { repo: "mona/kiosk", path: "README.md" },
    list_tree: { repo: "mona/kiosk", path: "src", limit: 10 },
    log: { repo: "mona/kiosk", path: "src", limit: 5 },
    compare: { repo: "mona/kiosk", base: "main", head: "fix" },
    search: { repo: "mona/kiosk", query: "kiosk" },
    pull_files: { repo: "mona/kiosk", number: 7 },
    promote: { repo: "mona/kiosk", number: 7, item: "Do it" },
    overlaps: { repo: "mona/kiosk", ref: "fix" },
    session: {},
    record: { repo: "mona/kiosk", read: "file", path: "README.md" },
    show_open: {},
    waiting_for_me: {},
    commit_files: {
      repo: "mona/kiosk",
      message: "Note",
      edits: [{ path: "NOTES.md", content: "hi", base: null }],
    },
    save_wiki_page: {
      repo: "mona/kiosk",
      page: "Home",
      content: "# Kiosk",
      base: null,
    },
    try_mod: {
      repo: "mona/kiosk",
      code: "export function register(on) {}",
      on: { schedule: true },
    },
    wiki_pages: { repo: "mona/kiosk" },
    ask_for_key: {
      repo: "mona/kiosk",
      name: "NPM_TOKEN",
      why: "Publishes the kiosk's package",
      hosts: ["registry.npmjs.org"],
      calls: null,
    },
    archived_refs: { repo: "mona/kiosk", ref: "refs/heads/scratch" },
    remove_archived: {
      repo: "mona/kiosk",
      archive: "refs/archive/heads/scratch/20261216T200000Z-7",
    },
    delete_repository: { repo: "mona/kiosk" },
  };

const argsFor = (t: Tool) => VALID_ARGS[t.name] ?? {};

const SCOUT = DIRECTORY.agents[0].id;

/** Issue 7 of mona/kiosk, as the Repo answers it: by mona, assigned to her agent scout. */
const ISSUE: Issues.Val = {
  repoId: 501,
  number: 7,
  title: "Flaky",
  body: "It fails on Tuesdays.",
  author: { accountId: 101, ownerId: null },
  version: "v1",
  isPull: false,
  authorRelation: "owner",
  state: "open",
  stateReason: null,
  locked: false,
  lockReason: null,
  labels: [],
  assignees: [SCOUT],
  milestone: null,
  comments: 1,
  reactions: {
    total: 0,
    counts: {
      "+1": 0,
      "-1": 0,
      laugh: 0,
      hooray: 0,
      confused: 0,
      heart: 0,
      rocket: 0,
      eyes: 0,
    },
  },
  createdAt: Date.UTC(2026, 11, 1),
  updatedAt: Date.UTC(2026, 11, 2),
  closedAt: null,
  closedBy: null,
  mergedAt: null,
  parent: null,
  parentElsewhere: null,
  subIssues: { total: 0, completed: 0 },
  dependencies: {
    blockedBy: 0,
    blocking: 0,
    totalBlockedBy: 0,
    totalBlocking: 0,
  },
  type: null,
};

const COMMENT: Issues.CommentVal = {
  repoId: 501,
  commentId: 9,
  issue: 7,
  author: { accountId: 102, ownerId: null },
  body: "Seen it too.",
  version: "v1",
  authorRelation: "none",
  reactions: ISSUE.reactions,
  createdAt: Date.UTC(2026, 11, 2),
  updatedAt: null,
};

/** scout's ask for a key, as the Repo answers it, with who was told. */
const askedKey = (reached: readonly string[]): Keys.AskMade => ({
  id: 4,
  agentId: SCOUT,
  ownerId: 101,
  name: "NPM_TOKEN",
  place: {
    hosts: ["registry.npmjs.org"],
    headers: [{ header: "authorization", how: "bearer" }],
    calls: null,
  },
  why: "Publishes the kiosk's package",
  askedAt: Date.UTC(2026, 11, 2),
  workRepoId: null,
  reached,
  page: "https://githost.ai/mona/kiosk/settings/keys/asks/4",
});

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);

/** Pull request 7 of mona/kiosk: scout's branch `fix`, waiting on hubot's review. */
const PULL: Pulls.Stored = {
  repoId: 501,
  number: 7,
  head: { ref: "fix", oid: HEAD, repoId: 501, goneAt: null },
  headCopy: null,
  base: { ref: "main", oid: BASE, repoId: 501 },
  draft: false,
  version: "v1",
  issue: { ...ISSUE, isPull: true, author: { accountId: SCOUT, ownerId: 101 } },
  maintainerCanModify: true,
  merged: null,
  mergeable: "clean",
  rebaseable: true,
  reviewState: "none",
  waitingOn: { kind: "reviewers", accounts: [102] },
  requestedReviewers: [102],
  requestedTeams: [],
  authorRelation: "owner",
  commits: 1,
  additions: 3,
  deletions: 1,
  changedFiles: 1,
  reviewComments: 0,
  revision: 1,
  sessions: null,
  sessionsTotal: null,
};

/** hubot's review of #7, given on an older head, and the line comment it carried. */
const SENT_BACK: Pulls.ReviewVal = {
  repoId: 501,
  reviewId: 3,
  pull: 7,
  author: { accountId: 102, ownerId: null },
  authorRelation: "member",
  state: "CHANGES_REQUESTED",
  body: "Keep the old name as an alias.",
  commitOid: BASE,
  revision: 1,
  submittedAt: Date.UTC(2026, 11, 3),
  version: "v1",
};
const lineComment = (
  commentId: number,
  accountId: number,
  body: string,
): Pulls.ReviewCommentVal => ({
  repoId: 501,
  commentId,
  pull: 7,
  threadResolved: false,
  reviewId: commentId === 1 ? 3 : null,
  author: { accountId, ownerId: null },
  authorRelation: "member",
  body,
  path: "src/name.ts",
  line: null,
  side: "RIGHT",
  startLine: null,
  startSide: null,
  commitOid: BASE,
  originalCommitOid: BASE,
  originalLine: 12,
  subject: "line",
  outdated: false,
  originalStartLine: null,
  diffHunk: "@@ -1 +1 @@",
  inReplyTo: commentId === 1 ? null : 1,
  reactions: ISSUE.reactions,
  createdAt: Date.UTC(2026, 11, 3),
  updatedAt: null,
  version: "v1",
});
/** A thread longer than one answer shows: its first comment and twelve replies. */
const THREAD: Pulls.ReviewThreadVal = {
  threadId: 1,
  pull: 7,
  path: "src/name.ts",
  resolved: {
    at: Date.UTC(2026, 11, 4),
    by: { accountId: 101, ownerId: null },
  },
  outdated: true,
  comments: [
    lineComment(1, 102, "This breaks callers."),
    ...Array.from({ length: 12 }, (_, i) =>
      lineComment(i + 2, SCOUT, "Reply " + String(i + 1)),
    ),
  ],
  more: false,
  replies: 12,
};

/** What auth's Account answers scout's whoami: its row, a live session on issue 7, its budget. */
const WHO: Account.WhoAmI = {
  account: {
    accountId: SCOUT,
    login: "mona/scout",
    name: "Scout",
    siteAdmin: false,
    type: "Bot",
    ownerId: 101,
    bio: "",
    createdAt: 1,
    revokedAt: null,
    retiredAt: null,
    placeholder: false,
    standIn: false,
    zone: null,
  },
  session: {
    id: "0123456789abcdef0123",
    runner: "laptop",
    runnerOwnerId: 101,
    harness: "claude-code",
    place: null,
    retiredWork: null,
    deletedWith: null,
    state: "running",
    since: Date.UTC(2026, 11, 3),
    startedAt: Date.UTC(2026, 11, 3),
    startedBy: 101,
    goal: { repo: "mona/kiosk", number: 7 },
    message: "Fix the flaky test.",
    renews: null,
    resumes: null,
    resumed: null,
    freshWhy: null,
    nativeId: null,
    workdir: null,
    endedAt: null,
    endedWhy: null,
    stopCause: null,
    unheardAt: null,
    wakeRefused: null,
    waitsUntil: null,
    wakeAgainAt: null,
    remoteControl: false,
    remoteControlUrl: null,
    remoteControlLink: null,
    asking: null,
    setup: null,
    failedTurn: null,
    model: null,
    effort: null,
    modelFrom: null,
    effortFrom: null,
    ran: null,
    goalSetAt: Date.UTC(2026, 11, 3),
    goalSetBy: 101,
    goalVersion: 0,
    endedBy: null,
    cause: null,
    wokenBy: null,
    wokenAt: null,
    wokenFrom: null,
    wokenAlso: null,
    overflowed: null,
    kept: null,
    guide: null,
  },
  budget: {
    budget: 10_000_000,
    spent: 2_500_000,
    allotted: 1_000_000,
    unpriced: [],
    exhaustedAt: null,
  },
  starts: { mayStart: true, models: ["claude-sonnet-5-5"], effort: null },
};

/** auth's Account: whoami, and usage recorded against a spent budget. */
/** scout's live session, as its Account answers it: started by mona. */
const SCOUT_SESSION: Session.View = {
  id: "0123456789abcdef0123",
  runner: "r-1",
  runnerOwnerId: 101,
  harness: "claude-code",
  place: null,
  retiredWork: null,
  deletedWith: null,
  state: "running",
  since: Date.UTC(2026, 11, 3),
  startedAt: Date.UTC(2026, 11, 3),
  startedBy: 101,
  goal: { repo: "mona/kiosk", number: 7 },
  message: "go",
  renews: null,
  resumes: null,
  resumed: null,
  freshWhy: null,
  nativeId: null,
  workdir: null,
  endedAt: null,
  endedWhy: null,
  stopCause: null,
  unheardAt: null,
  wakeRefused: null,
  waitsUntil: null,
  wakeAgainAt: null,
  remoteControl: false,
  remoteControlUrl: null,
  remoteControlLink: null,
  asking: null,
  setup: null,
  failedTurn: null,
  model: null,
  effort: null,
  modelFrom: null,
  effortFrom: null,
  ran: null,
  goalSetAt: Date.UTC(2026, 11, 3),
  goalSetBy: 101,
  goalVersion: 1,
  endedBy: null,
  cause: null,
  wokenBy: null,
  wokenAt: null,
  wokenFrom: null,
  wokenAlso: null,
  overflowed: null,
  kept: null,
  guide: null,
};

/** A budget of $5, $1 spent. */
const FIVE_DOLLARS = {
  budget: 5_000_000,
  spent: 1_000_000,
  allotted: 0,
  unpriced: [],
  exhaustedAt: null,
};

/** An agent's goal as its Account answers a set, a claim or a call on it. */
function goalAnswer(s: Sent): Goal.Read & Pick<Goal.SetView, "hears"> {
  const cleared = s.path === "/goal" && at(s.body, "goal") === null;
  const called = at(s.body, "verdict") === "done";
  const sentence = at(s.body, "goal", "sentence");
  return {
    goal:
      cleared || called
        ? null
        : {
            sentence: typeof sentence === "string" ? sentence : "Tills open",
            body: "",
            issue: null,
            state: s.path === "/goal/claim" ? "says_done" : "working",
            stateAt: 0,
            setBy: 101,
            setAt: 0,
            version: 2,
            claim: null,
            started: true,
            heard: null,
          },
    lastCall: null,
    met: null,
    asked: null,
    askedBefore: [],
    mayCall: false,
    rest: null,
    hears: "at-start",
  };
}

/** scout as its owner's Account lists it in the tree: running, on issue 7, with $5. */
const SCOUT_IN_TREE: Agents.TreePage["agents"][number] = {
  key: {
    accountId: SCOUT,
    ownerId: 101,
    name: "scout",
    login: "mona/scout",
    revoked: false,
  },
  displayName: "Scout",
  createdAt: 0,
  creatorId: 101,
  creatorLeft: false,
  asks: null,
  session: {
    state: "running",
    since: Date.UTC(2026, 11, 3),
    session: SCOUT_SESSION.id,
  },
  usage: null,
  budget: FIVE_DOLLARS,
  goal: "mona/kiosk#7",
  stop: null,
  changedAt: 0,
  readyForYou: false,
  spendWithheld: false,
  unavailable: false,
  path: "",
  created: 0,
  depth: 1,
  children: 0,
  mayStart: true,
};

function accountAnswer(s: Sent): Answer {
  if (s.path.startsWith("/proposals")) return { status: 200, body: PROPOSAL };
  if (s.path.startsWith("/claude?"))
    return {
      status: 200,
      body: { containers: true, credential: { state: "kept" } },
    };
  if (s.path === "/goal/turn")
    return {
      status: 200,
      body: {
        goal: {
          sentence: "Index the field notes",
          issue: null,
          version: 1,
          state: "working",
        },
        moved: false,
        remoteControlLive: false,
        asked: [],
      },
    };
  if (["/goal/rest", "/goal/asked", "/goal/answered"].includes(s.path))
    return { status: 204, body: null };
  if (s.path === "/questions")
    return { status: 200, body: { open: [ASKED], ended: [], there: true } };
  if (s.path === "/questions/0123456789abcdef0123/take")
    return { status: 200, body: { answer: null } };
  if (s.path === "/timers")
    return {
      status: 200,
      body: { moved: false, restore: [], refused: [], wakes: true },
    };
  if (s.path === "/whoami") return { status: 200, body: WHO };
  if (s.path === "/" && s.method === "PATCH")
    return { status: 200, body: s.body };
  if (s.path === "/session/machine")
    return {
      status: 200,
      body: {
        session: "0123456789abcdef0123",
        transcripts: "unasked",
        again: false,
      },
    };
  // Held elsewhere: the window stays left (githost#725).
  if (s.path === "/session/machine/back")
    return {
      status: 200,
      body: {
        back: false,
        held: { place: "computer", state: "working", since: 0 },
        endedBy: null,
      },
    };
  if (s.method === "PUT" && s.path.startsWith("/transcripts/"))
    return { status: 200, body: { ok: true } };
  if (s.path === "/session/machine/end") return { status: 204, body: null };
  if (s.path.endsWith("/reassign"))
    return { status: 202, body: { agent: SCOUT, to: SCOUT + 1 } };
  if (s.path === "/creator")
    return {
      status: 200,
      body: {
        accountId: SCOUT,
        creatorId: SCOUT + 1,
        chain: [SCOUT + 1],
        endedTokens: [],
      } satisfies Agents.Adopted,
    };
  if (s.path.startsWith("/agents?"))
    return {
      status: 200,
      body: {
        agents: [SCOUT_IN_TREE],
        next: null,
      } satisfies Agents.TreePage,
    };
  if (s.path.startsWith("/session/list"))
    return {
      status: 200,
      body: {
        sessions: [{ ...SCOUT_SESSION, usage: null, renewedBy: null }],
        next: null,
        chosen: { model: null, effort: null },
        yourLogin: false,
        begun: true,
        afresh: false,
        timer: null,
        tasks: null,
        waitsToStart: null,
        ownersTold: false,
        window: null,
        waitsOn: null,
        held: null,
        lost: null,
        offline: null,
      } satisfies Session.List,
    };
  if (s.path === "/session" && s.method === "DELETE")
    return { status: 204, body: null };
  if (s.path === "/remove" && s.method === "POST")
    return { status: 202, body: { job: "j1" } };
  if (s.path.startsWith("/stop/tree"))
    return {
      status: s.method === "GET" ? 200 : 202,
      body: {
        going: s.method === "DELETE" ? "start" : "stop",
        started:
          s.method === "DELETE" ? { by: "mona", at: 1_700_000_001_000 } : null,
        at: 1_700_000_000_000,
        by: "mona",
        why: "",
        done: false,
        counts: {
          agents: 2,
          waiting: 1,
          stopping: 1,
          stopped: 0,
          started: 0,
          working: 1,
          outside: 0,
          own: 0,
          refused: 0,
          spared: 0,
        },
        agents: [
          {
            memberId: 2 ** 40 + 1,
            seq: 1,
            waiting: false,
            after: 0,
            attempt: 0,
            failed: null,
            stands: {
              login: "mona/scout",
              state: "stopping",
              ending: { since: 1_700_000_000_000, place: "githost" },
              working: true,
              outside: false,
              own: null,
              refused: null,
            },
          },
          {
            memberId: 2 ** 40 + 999,
            seq: 2,
            waiting: true,
            after: 0,
            attempt: 1,
            failed: "It didn't answer",
            stands: null,
          },
        ],
        next: null,
      } satisfies StopWalk.View,
    };
  if (s.path === "/stop" && s.method === "DELETE")
    return { status: 204, body: null };
  if (s.path === "/stop" && s.method === "PUT")
    return {
      status: 200,
      body: {
        stopped: { at: 1_700_000_000_000, by: "mona", why: "", top: null },
        session: null,
      } satisfies Session.Stopped,
    };
  // The Account says whether it was retired already: ranger, as the directory has it too.
  if (s.path === "/retire" && s.method === "POST")
    return {
      status: 202,
      body: { already: s.name === "a" + String(2 ** 40 + 3) },
    };
  if (s.path === "/starts")
    return {
      status: 200,
      body: {
        mayStart: at(s.body, "mayStart") !== false,
        models: null,
        effort: "high",
      } satisfies Agents.Starts,
    };
  if (s.path.startsWith("/goal"))
    return {
      status: s.path === "/goal/calls" ? 201 : 200,
      body: goalAnswer(s),
    };
  if (s.path === "/session")
    return {
      status: s.method === "POST" ? 201 : 200,
      body: {
        ...SCOUT_SESSION,
      } satisfies Session.View,
    };
  if (s.path.startsWith("/transcripts/"))
    return {
      status: 200,
      body: {
        from: 0,
        // As githost stores it: each line at the length it came in.
        text: '{"type":"user"}      \n          \n{"type":"user","message":"a ',
        next: null,
        before: null,
        final: false,
        pluginOld: false,
      } satisfies Session.TranscriptPage,
    };
  if (s.path.startsWith("/budget?"))
    return {
      status: 200,
      body: {
        state: FIVE_DOLLARS,
        pace: { perHour: 0, lastDay: 0 },
        slots: [],
        lowAt: null,
        ledger: [
          {
            id: "fund:3",
            at: Date.UTC(2026, 11, 3),
            kind: "fund",
            amount: 5_000_000,
            by: 101,
            other: null,
            session: null,
            uncached: 0,
            cached: 0,
            output: 0,
            budget: 5_000_000,
            spent: 0,
            allotted: 0,
            before: null,
          },
          {
            id: "spend:2",
            at: Date.UTC(2026, 11, 2),
            kind: "spend",
            amount: 1_000_000,
            by: null,
            other: 102,
            session: "0123456789abcdef0123",
            uncached: 10,
            cached: 20,
            output: 30,
            budget: 5_000_000,
            spent: 1_000_000,
            allotted: 0,
            before: null,
          },
        ],
        next: null,
        funded: [{ by: 101, part: 5_000_000 }],
        spentBelow: 0,
        spendsFrom: 101,
      } satisfies Budget.View,
    };
  if (s.path === "/budget" && s.method === "PUT")
    return at(s.body, "was") === 5_000_000
      ? {
          status: 200,
          body: {
            set: true,
            state: {
              ...FIVE_DOLLARS,
              budget:
                at(s.body, "budget") === null
                  ? null
                  : Number(at(s.body, "budget")),
            },
            floor: false,
            back: 1_000_000,
            resumed: false,
          } satisfies Budget.SetAnswer,
        }
      : {
          status: 200,
          body: {
            set: false,
            state: FIVE_DOLLARS,
          } satisfies Budget.SetAnswer,
        };
  if (s.path === "/budget/fund")
    return {
      status: 200,
      body: {
        state: {
          ...FIVE_DOLLARS,
          budget: 5_000_000 + Number(at(s.body, "amount")),
        },
        resumed: true,
      } satisfies Budget.Funded,
    };
  if (s.path === "/session/usage")
    return {
      status: 200,
      body: {
        budget: {
          budget: 1_000_000,
          spent: 1_000_000,
          allotted: 0,
          unpriced: [],
          exhaustedAt: 5,
        },
        lowered: { by: 101, at: Date.UTC(2026, 11, 3) },
        ended: true,
      } satisfies Session.UsageRecorded,
    };
  return { status: 404, body: { type: "not-found", message: "Not Found" } };
}

/** A head the fake Repo's gate refuses to merge. */
const BLOCKED = "b".repeat(40);
/** The base's tip after the fake Repo merges. */
const MERGED = "c".repeat(40);

/** The gate's one blocker, as the merge box says it. */
const REVIEWS_BLOCKER: Merge.Blocker = {
  rule: "required_pull_request_reviews",
  reason: "1 approving review is required",
  hint: "Ask someone with write access to review it",
  scope: "pull",
};

/** The Repo's answers to the issue, pull and merge tools' calls. */
/** Status 4 of mona/scout's, as mona/kiosk keeps it: about issue 7 there. */
const SCOUT_STATUS: Said.Val = {
  homeId: 101,
  statusId: 4,
  agentId: 2 ** 40 + 1,
  at: Date.UTC(2026, 11, 3),
  text: "Moving the carriers",
  issue: { number: 7 },
  first: null,
  removed: null,
};

/** A body's string, or `or` for anything else. */
const textOr = <T>(v: unknown, or: T): string | T =>
  typeof v === "string" ? v : or;

/** A body's number, or `or` for anything else. */
const numberOr = (v: unknown, or: number): number =>
  typeof v === "number" ? v : or;

/** A body's strings, or none for anything else. */
const stringsOf = (v: unknown): readonly string[] =>
  Array.isArray(v) ? v.filter((e) => typeof e === "string") : [];

/** A merge method as asked: squash or rebase, or merge for anything else. */
const methodOf = (v: unknown): Pulls.MergeMethod =>
  v === "squash" || v === "rebase" ? v : "merge";

/** A watched thing as asked (`issue/7`); `issue/0` for anything else. */
function thingOf(v: unknown): Watches.Thing {
  const [kind = "", id = ""] = typeof v === "string" ? v.split("/", 2) : [];
  return (kind === "run" ||
    kind === "commit" ||
    kind === "issue" ||
    kind === "pull") &&
    id !== ""
    ? `${kind}/${id}`
    : "issue/0";
}

/** What a viewer may do with an issue, allowed. */
const ALLOWED = { allowed: true, reason: null, hint: null };

/** Issue 7's page, as the Repo answers mona: its one comment, and pickers with nothing in them. */
function issuePage(path: string): Issues.PageRead {
  return {
    issue: ISSUE,
    viewer: {
      account: PERSON.id,
      role: "admin",
      can: {
        comment: ALLOWED,
        edit: ALLOWED,
        close: ALLOWED,
        triage: ALLOWED,
        lock: ALLOWED,
        pin: ALLOWED,
        react: ALLOWED,
      },
      reactions: [],
      subscription: null,
    },
    timeline: {
      total: 1,
      head: [{ kind: "comment", comment: COMMENT }],
      headNext: null,
      // As the Repo answers an offset into a timeline that fits whole: the slice lies between
      // the head and the tail, so it's empty, and the items are the head's.
      middle: path.includes("timeline_from=")
        ? { from: 1, items: [], next: null }
        : null,
      tailFrom: 1,
      tail: [],
    },
    fresh: null,
    pinned: [],
    labels: { items: [], total: 0 },
    milestones: { items: [], total: 0 },
    types: [],
    dependencies: { blockedBy: [], blocking: [] },
    quiet: [{ agentId: SCOUT, days: 4 }],
  };
}

/** An issue with no parent, sub-issues or dependencies, as GET /issues/:n/family answers it. */
const NO_FAMILY: Issues.Family = {
  parent: null,
  parentElsewhere: null,
  subIssues: [],
  subIssueOrder: [],
  blockedBy: [],
  blocking: [],
};

function repoAnswer(s: Sent): Answer {
  if (s.path === "/keys/asks" && s.method === "POST")
    return { status: 201, body: askedKey(["mona"]) };
  // Whether the caller reads the repository, asked when a call ends in an error: they do here.
  if (s.path === "/" && s.method === "GET")
    return { status: 200, body: { repo: {}, protects: [] } };
  if (s.path === "/own" && s.method === "DELETE")
    return { status: 204, body: null };
  // Nothing was spent here.
  if (s.path.startsWith("/spend?"))
    return {
      status: 200,
      body: { rows: [], more: false } satisfies Spend.Rows,
    };
  if (s.path.startsWith("/refs/kept"))
    return s.method === "DELETE"
      ? { status: 202, body: { removed: 1 } satisfies Refs.KeptRemoved }
      : {
          status: 200,
          body: { items: [], next: null } satisfies Repo.Page<Refs.KeptVal>,
        };
  if (s.path === "/statuses/101/4" && s.method === "GET")
    return { status: 200, body: SCOUT_STATUS };
  if (s.path.startsWith("/statuses"))
    return s.method === "POST"
      ? {
          status: 201,
          body: {
            visibility: "private",
            open: false,
            shown: true,
          } satisfies Said.Readers,
        }
      : s.method === "DELETE"
        ? { status: 204, body: null }
        : {
            status: 200,
            body: { statuses: [], next: null } satisfies Said.List,
          };
  // A comment's history (the history tool): one version, by the caller.
  if (s.path.startsWith("/issues/versions") && s.method === "GET")
    return {
      status: 200,
      body: {
        items: [
          {
            version: 1,
            actor: 101,
            reason: "edit",
            at: 1_700_000_000_000,
            bytes: 9,
            prior: JSON.stringify("first try"),
          },
        ],
      },
    };
  if (s.path === "/issues/7/promote")
    return {
      status: 201,
      body: {
        number: 12,
        parentRefused: null,
      } satisfies Issues.Promoted,
    };
  if (s.path === "/issues/9/promote")
    return {
      status: 201,
      body: {
        number: 14,
        parentRefused: "#9 has 100 sub-issues, the most an issue can have",
      } satisfies Issues.Promoted,
    };
  if (s.path === "/push-hooks?per_page=1&before=42")
    return {
      status: 200,
      body: {
        mods: [],
        registering: { count: 0, limit: 100, resets: 1_700_000_000_000 },
        schedules: [],
        limit: 1,
        runs: [modRun(41), modRun(40)],
        stopped: [],
        failed: [],
        refused: [],
      } satisfies PushHooks.Listing,
    };
  if (s.path === "/push-hooks/try")
    return {
      status: 200,
      body: {
        file: { name: "mod.ts", from: "code", permissions: {} },
        answers: "mona",
        on: {
          event: "schedule",
          id: null,
          from: "schedule",
          at: 1_700_000_000_000,
          by: null,
          writes: null,
          number: null,
          title: null,
        },
        payload: { event: "schedule" },
        hooks: [
          {
            hook: "mod/weekly",
            event: "schedule",
            ran: true,
            why: null,
            outcome: "pass",
            message: null,
            logs: [],
            ms: 2,
            comments: [
              { on: { issue: 3 }, body: "Three are open.", refused: null },
            ],
            notices: [],
            start: null,
            calls: [],
          },
        ],
      } satisfies PushHooks.Trial,
    };
  if (s.path.startsWith("/overlaps?"))
    return {
      status: 200,
      body: {
        hits: [
          {
            path: "src/a.ts",
            ref: "refs/heads/other",
            pull: 9,
            agentId: SCOUT,
            ownerId: 101,
            pushedAt: Date.UTC(2026, 11, 3),
          },
        ],
        more: true,
        older: true,
      } satisfies Overlaps.Page,
    };
  if (s.path === "/wiki" && s.method === "POST")
    return {
      status: 200,
      body: { wikiId: 502, name: "kiosk.wiki", created: true },
    };
  if (s.path === "/wiki/pages" && s.method === "POST")
    return {
      status: 200,
      body: {
        saved: true,
        path: "Home.md",
        commit: "c".repeat(40),
        blob: "e".repeat(40),
        merged: false,
        unchanged: false,
      },
    };
  if (s.path === "/commits" && s.method === "POST")
    return {
      status: 201,
      body: {
        commit: "c".repeat(40),
        tree: "d".repeat(40),
        old: HEAD,
        blobs: { "NOTES.md": "e".repeat(40) },
      } satisfies Commits.Committed,
    };
  if (s.path === "/pulls/7/merge" && s.method === "PUT")
    return at(s.body, "sha") === BLOCKED
      ? {
          status: 405,
          body: {
            type: "not-mergeable",
            message: "protected branch",
            blockers: [REVIEWS_BLOCKER],
          },
        }
      : {
          status: 200,
          body: {
            ok: true,
            oid: MERGED,
            method: "merge",
            merged: true,
            bypass: null,
          } satisfies Merge.Done,
        };
  if (s.path === "/pulls/7/merge")
    return {
      status: 200,
      body: {
        gate: {
          number: 7,
          pattern: "main",
          approvals: [],
          required: 1,
          strict: false,
          checked: true,
          head: HEAD,
          tip: BASE,
          bypassed: [],
          blockers: [REVIEWS_BLOCKER],
          failing: [],
          requiredChecks: [],
          mergeableState: "blocked",
          methods: null,
        },
        allowed: ["merge", "squash"],
        autoMerge: null,
        approvalMerges: false,
        baseSince: null,
        canMerge: false,
        canAutoMerge: false,
        suggestUpdate: false,
        codeOwners: null,
        doneWith: null,
        missing: null,
        notCounted: [],
      } satisfies Merge.MergeBox,
    };
  if (s.path === "/pulls/7/queue" && s.method === "PUT")
    return {
      status: 200,
      body: {
        number: 7,
        title: PULL.issue.title,
        author: { accountId: 101, ownerId: null },
        base: "main",
        position: 2,
        state: "QUEUED",
        enqueuer: { accountId: 101, ownerId: null },
        jump: false,
        enqueuedAt: Date.UTC(2026, 11, 3),
        head: textOr(at(s.body, "expectedHead"), HEAD),
        group: null,
        checks: null,
        waitingAhead: false,
      } satisfies MergeQueue.EntryVal,
    };
  if (
    (s.path === "/pulls/7/auto-merge" || s.path === "/pulls/7/queue") &&
    s.method === "DELETE"
  )
    return { status: 204, body: null };
  if (s.path === "/pulls/7/auto-merge" && s.method === "PUT")
    return {
      status: 200,
      body: {
        enabledBy: { accountId: 101, ownerId: null },
        enabledAt: 0,
        method: methodOf(at(s.body, "method")),
        commitTitle: textOr(at(s.body, "commitTitle"), null),
        commitMessage: null,
      } satisfies Pulls.AutoMerge,
    };
  if (s.path.startsWith("/refs?")) {
    const prefix = new URLSearchParams(s.path.slice(6)).get("prefix") ?? "";
    const known = ["refs/heads/fix", "refs/heads/main", "refs/heads/next"];
    return {
      status: 200,
      body: {
        items: known
          .filter((n) => n.startsWith(prefix))
          .slice(0, 1)
          .map((name) => ({ name, oid: HEAD, peeled: null })),
        next: null,
      } satisfies Repo.Page<Refs.Val>,
    };
  }
  if (
    s.path === "/pulls" ||
    s.path === "/pulls/7" ||
    s.path === "/pulls/7/requested_reviewers"
  )
    return { status: s.method === "POST" ? 201 : 200, body: PULL };
  if (s.method === "GET" && s.path.startsWith("/pulls/7/reviews?"))
    return {
      status: 200,
      body: {
        items: [SENT_BACK],
        next: "3",
      } satisfies Repo.Page<Pulls.ReviewVal>,
    };
  if (s.method === "GET" && s.path.startsWith("/pulls/7/threads?"))
    return {
      status: 200,
      body: {
        items: [THREAD],
        next: null,
      } satisfies Repo.Page<Pulls.ReviewThreadVal>,
    };
  if (s.method === "POST" && s.path === "/pulls/7/comments")
    return {
      status: 201,
      body: {
        ...lineComment(12, PERSON.id, textOr(at(s.body, "body"), "")),
        reviewId: null,
        inReplyTo: null,
        path: "src/a.ts",
        line: 4,
        commitOid: HEAD,
        createdAt: Date.UTC(2026, 11, 3),
      } satisfies Pulls.ReviewCommentVal,
    };
  if (s.path === "/pulls/comments/11/resolution")
    return { status: 204, body: null };
  if (s.method === "GET" && s.path === "/pulls/comments/11")
    return {
      status: 200,
      body: lineComment(11, 102, "This breaks callers."),
    };
  if (s.path === "/pulls/comments/14/resolution")
    return { status: 503, body: { type: "unavailable", message: "later" } };
  if (s.path === "/pulls/comments/13/resolution")
    return {
      status: 403,
      body: { type: "forbidden", message: "this conversation is locked" },
    };
  if (s.path === "/pulls/7/reviews")
    return {
      status: 200,
      body: {
        repoId: 501,
        reviewId: 3,
        pull: 7,
        author: { accountId: 101, ownerId: null },
        authorRelation: "owner",
        state: "APPROVED",
        body: "",
        commitOid: HEAD,
        revision: 1,
        submittedAt: Date.UTC(2026, 11, 3),
        version: "v1",
      } satisfies Pulls.ReviewVal,
    };
  if (s.path.startsWith("/issues/similar?"))
    return {
      status: 200,
      body: {
        items: [
          { number: 6, title: "Flaky login test", isPull: false },
          { number: 5, title: "Fix the flaky login", isPull: true },
        ],
      } satisfies Issues.Similar,
    };
  if (s.path.startsWith("/issues?"))
    return {
      status: 200,
      body: {
        items: [ISSUE],
        next: null,
        counts: { open: 1, closed: 0 },
        quiet: [{ agentId: SCOUT, days: 4 }],
      } satisfies Issues.Listed,
    };
  if (s.path.startsWith("/issues/7/page"))
    return { status: 200, body: issuePage(s.path) };
  if (s.path === "/issues/comments/9/pin")
    return s.method === "DELETE"
      ? { status: 204, body: null }
      : {
          status: 200,
          body: { ...COMMENT, pin: { at: 1, by: 102 } },
        };
  if (s.path.startsWith("/issues/comments/9"))
    return s.method === "DELETE"
      ? { status: 204, body: null }
      : { status: 200, body: COMMENT };
  if (s.path === "/issues/7/comments") return { status: 201, body: COMMENT };
  if (s.path === "/issues")
    return {
      status: 201,
      body: {
        ...ISSUE,
        number: 8,
      } satisfies Issues.Val,
    };
  if (s.path === "/issues/7") return { status: 200, body: ISSUE };
  if (/^\/issues\/\d+\/family$/.test(s.path))
    return { status: 200, body: NO_FAMILY };
  if (s.path === "/issues/9" && s.method === "GET")
    return {
      status: 200,
      body: { ...ISSUE, number: 9, parent: 3 } satisfies Issues.Val,
    };
  if (s.path === "/issues/4/sub_issues" && s.method === "POST")
    return at(s.body, "sub_issue_id") === 8
      ? {
          status: 422,
          body: {
            type: "validation",
            message: "#4 has 100 sub-issues, the most an issue can have",
          },
        }
      : { status: 201, body: { ...ISSUE, number: 4 } satisfies Issues.Val };
  if (/^\/issues\/\d+\/sub_issues?$/.test(s.path))
    return { status: s.method === "POST" ? 201 : 200, body: ISSUE };
  if (/^\/issues\/\d+\/dependencies\/blocked_by$/.test(s.path))
    return {
      status: 200,
      body: {
        ...ISSUE,
        dependencies: {
          blockedBy: 1,
          blocking: 0,
          totalBlockedBy: 2,
          totalBlocking: 0,
        },
      } satisfies Issues.Val,
    };
  if (s.path === "/watches/fix/once")
    return at(s.body, "thing") === "issue/7"
      ? {
          status: 200,
          body: {
            done: { what: "closed as completed", how: "", by: null },
          } satisfies Watches.OnceAnswer,
        }
      : {
          status: 201,
          body: {
            watch: {
              accountId: PERSON.id,
              watchId: "fix",
              ref: null,
              paths: [],
              once: {
                thing: thingOf(at(s.body, "thing")),
                why: textOr(at(s.body, "why"), ""),
                expiresAt: 0,
              },
              createdAt: 0,
              updatedAt: 0,
            },
            waitsFor: "2 builds of the commit to finish",
          } satisfies Watches.OnceAnswer,
        };
  if (s.path === "/watches/agents")
    return s.method === "DELETE"
      ? { status: 204, body: null }
      : {
          status: 201,
          body: {
            watch: {
              accountId: PERSON.id,
              watchId: "agents",
              ref: null,
              paths: stringsOf(at(s.body, "paths")),
              createdAt: 0,
              updatedAt: 0,
            },
            created: true,
          } satisfies Watches.PutAnswer,
        };
  return { status: 404, body: { type: "not-found", message: "Not Found" } };
}

/** Answers a Domain gives each tool's call, as its client decodes them. */
/** What an agent said, as its home Tenant keeps it. */
const SAID: Tenant.Status.Val = {
  id: 4,
  at: Date.UTC(2026, 11, 3),
  agentId: SCOUT,
  session: null,
  text: "Moving the carriers",
  issue: { repoId: 501, repo: "mona/kiosk", number: 7 },
  removed: null,
  sessionNow: null,
  agentNow: null,
};

/** What the home answers `status_since`: the status above, and a push and an issue opened since. */
const SINCE: Tenant.Status.Since = {
  own: SAID,
  acted: [
    {
      at: Date.UTC(2026, 11, 3, 1),
      repoId: 501,
      kind: "refs.pushed",
      subject: { kind: "ref", id: "refs/heads/carriers" },
      title: null,
      head: "0a1b2c3d4e5f60718293a4b5c6d7e8f901234567",
    },
    {
      at: Date.UTC(2026, 11, 3, 2),
      repoId: 501,
      kind: "issues.opened",
      subject: { kind: "issue", id: "9" },
      title: "Carriers drop on retry",
      head: null,
    },
    {
      at: Date.UTC(2026, 11, 3, 3),
      repoId: 501,
      kind: "releases.published",
      subject: { kind: "release", id: "12" },
      title: null,
      head: null,
    },
  ],
  more: false,
  retainedSince: 0,
};

/** Scout's newest session, failed at its start clone, as its owner's Tenant has it. */
const SCOUT_FAILED: Tenant.Feed.AgentStats = {
  agentId: 2 ** 40 + 1,
  lastAt: null,
  lastPushAt: null,
  repos: 0,
  now: {
    session: "0123456789abcdef0123",
    state: "none",
    cause: "fetch-failed",
    at: Date.UTC(2026, 11, 16, 9),
  },
};

/** A status's issue as sent: its number in a repository found by id; null for anything else. */
function statusIssueOf(v: unknown): Tenant.Status.Val["issue"] {
  const repoId = at(v, "repoId");
  const repo = at(v, "repo");
  const number = at(v, "number");
  return typeof repoId === "number" &&
    typeof repo === "string" &&
    typeof number === "number"
    ? { repoId, repo, number }
    : null;
}

function tenantAnswer(s: Sent): Answer {
  if (s.method === "DELETE") return { status: 204, body: null };
  if (s.path === "/projects/standing")
    return { status: 200, body: { standing: "owner", cap: null, repos: [] } };
  if (s.path === "/waiting")
    return {
      status: 200,
      body: {
        waiting: [{ on: "check", person: false }],
        lapsed: null,
        questions: [],
        elsewhere: [],
      },
    };
  if (s.path.startsWith("/feed/agents/now?"))
    return {
      status: 200,
      body: {
        agents: [
          {
            agentId: SCOUT_FAILED.agentId,
            now: SCOUT_FAILED.now,
            waitsForPlace: false,
            stands: null,
            asks: null,
            said: {
              text: "Reading the logs",
              at: Date.UTC(2026, 11, 16, 8),
              cut: true,
            },
            lastActiveAt: Date.UTC(2026, 11, 16, 8, 30),
            goal: {
              state: "says_done",
              sentence: "Keep main green",
              mayAnswer: true,
            },
          },
        ],
        refused: [],
      } satisfies Tenant.Feed.AgentsNowAnswer,
    };
  if (s.path.startsWith("/agents/listing/given?"))
    return { status: 200, body: { agents: [] } };
  if (s.path.startsWith("/agents/listing?"))
    return {
      status: 200,
      body: {
        agents: [],
        next: null,
        total: null,
      } satisfies Tenant.Listing.Page,
    };
  if (s.path.startsWith("/feed/agents"))
    return {
      status: 200,
      body: { agents: [SCOUT_FAILED] } satisfies Tenant.Feed.AgentsAnswer,
    };
  if (s.path === "/statuses/since") return { status: 200, body: SINCE };
  return s.method === "POST"
    ? {
        status: 201,
        body: {
          ...SAID,
          issue: statusIssueOf(at(s.body, "issue")),
        } satisfies Tenant.Status.Val,
      }
    : {
        status: 200,
        body: { statuses: [SAID], next: 4 } satisfies Tenant.Status.List,
      };
}

/** mona/kiosk, as the merged reads answer it to mona. */
const KIOSK: Reads.ReadableAnswer["found"][number]["repo"] = {
  repoId: 501,
  name: "kiosk",
  ownerId: 101,
  ownerLogin: "mona",
  visibility: "public",
  createdAt: 0,
  description: null,
  topics: [],
  defaultBranch: "main",
  parentId: null,
  updatedAt: 0,
  pushedAt: null,
  lastPush: null,
  refs: 1,
  openPulls: 0,
  archived: false,
  hasWiki: true,
  hasIssues: true,
  isTemplate: false,
  role: "admin",
};

/** A thread on the caller's Inbox, as the Inbox lists it: read, with nothing more said of it. */
const inboxThread = (
  t: Pick<Inbox.Thread, "threadId" | "reason"> & Partial<Inbox.Thread>,
): Inbox.Thread => ({
  repo: null,
  subject: { type: "Issue", number: 1, title: "", url: "" },
  unread: false,
  updatedAt: 0,
  lastReadAt: null,
  actor: null,
  relation: null,
  role: null,
  retiredMentionId: null,
  watch: null,
  reach: null,
  change: null,
  text: null,
  ...t,
});

/** The caller's Inbox's threads: a watch's, a mention off any repository, and two in mona/kiosk. */
const THREADS: readonly Inbox.Thread[] = [
  inboxThread({
    threadId: 1,
    reason: "watch",
    repo: { repoId: 501, tenantId: 1, visibility: "public" },
    watch: {
      watchId: "agents-md",
      ref: "refs/heads/main",
      before: "a".repeat(40),
      after: "b".repeat(40),
      paths: ["AGENTS.md"],
      total: 1,
    },
    updatedAt: Date.UTC(2026, 11, 3),
  }),
  inboxThread({ threadId: 2, reason: "mention" }),
  inboxThread({
    threadId: 3,
    reason: "goal_closed",
    repo: { repoId: 501, tenantId: 1, visibility: "public" },
    subject: { type: "Issue", number: 9, title: "Ship 1.0", url: "" },
    updatedAt: Date.UTC(2026, 11, 1),
  }),
  inboxThread({
    threadId: 4,
    reason: "mention",
    repo: { repoId: 501, tenantId: 1, visibility: "public" },
    subject: { type: "Issue", number: 12, title: "Which font?", url: "" },
    updatedAt: Date.UTC(2026, 11, 2),
  }),
];

/** An open pull request of scout's in mona/kiosk, as the merged reads list it to mona. */
const reviewListed = (
  number: number,
  title: string,
  updatedAt: number,
  waitingOn: Pulls.Stored["waitingOn"],
): Reads.ReviewsAnswer["reviews"][number] => ({
  repoId: 501,
  number,
  kind: "pull",
  state: "open",
  title,
  authorId: SCOUT,
  authorRelation: "none",
  involved: [],
  createdAt: updatedAt,
  updatedAt,
  closedAt: null,
  mergedAt: null,
  comments: 0,
  pull: {
    baseRef: "main",
    draft: false,
    reviewState: "none",
    mergeable: "clean",
    waitingOn,
    additions: 1,
    deletions: 0,
    changedFiles: 1,
    revision: 1,
    failingRequired: [],
    failingUrls: [],
    checks: null,
    myVerdict: null,
  },
  queue: null,
  labels: [],
  role: "admin",
  waitingSince: updatedAt,
});

/** Run `seq` of a mod that threw. */
const modRun = (seq: number): PushHooks.RunRow => ({
  seq,
  ref: "",
  old: "",
  new: "",
  hook: "triage",
  event: "issues.labeled",
  outcome: "threw",
  message: "e.label is undefined",
  ms: 3,
  bundle: "b".repeat(40),
  agent: "mona",
  at: 1_700_000_000_000,
  wrote: false,
  startRefused: false,
  refusal: null,
});

function answerFor(s: Sent): Answer {
  if (s.method === "POST" && s.path === "/repos")
    return {
      status: 201,
      body: {
        repoId: 503,
        name: textOr(at(s.body, "name"), ""),
        owner: { id: numberOr(at(s.body, "owner", "id"), 0) },
      } satisfies Repo.Created,
    };
  if (s.path === "/reads/readable")
    return {
      status: 200,
      body: {
        ...ALL_READ,
        found: [{ asked: "mona/kiosk", repo: KIOSK }],
      } satisfies Reads.ReadableAnswer,
    };
  const code = /^\/code\/(\w+)$/.exec(s.path)?.[1];
  if (code !== undefined) return codeAnswer(code);
  if (s.path.startsWith("/reads/repos"))
    return {
      status: 200,
      body: {
        repos: [KIOSK],
        cursor: "c1",
      } satisfies Reads.ReposAnswer,
    };
  if (s.path.startsWith("/threads?"))
    return {
      status: 200,
      body: {
        threads: THREADS,
        next: "n",
      } satisfies Inbox.ThreadsAnswer,
    };
  if (s.path.startsWith("/reads/reviews"))
    return {
      status: 200,
      body: {
        reviews: [
          reviewListed(7, "Fix", Date.UTC(2026, 11, 3), {
            kind: "reviewers",
            accounts: [PERSON.id],
          }),
          reviewListed(8, "Not yours", Date.UTC(2026, 11, 6), {
            kind: "author",
            accounts: [SCOUT],
          }),
        ],
        cursor: null,
      } satisfies Reads.ReviewsAnswer,
    };
  if (s.path === "/watches/waiting")
    return {
      status: 200,
      body: { waiting: null, others: [] } satisfies Inbox.WatchesWaiting,
    };
  if (s.path.startsWith("/watches"))
    return {
      status: 200,
      body: {
        watches: [
          {
            repoId: 501,
            watchId: "agents-md",
            ref: null,
            paths: ["AGENTS.md"],
            createdAt: Date.UTC(2026, 11, 1),
            updatedAt: Date.UTC(2026, 11, 2),
            lastRangAt: Date.UTC(2026, 11, 3),
          },
        ],
        next: null,
      } satisfies Inbox.WatchesAnswer,
    };
  if (s.path === "/deliveries/take" || s.path === "/deliveries/waiting")
    return {
      status: 200,
      body: { delivery: null } satisfies Inbox.TakeAnswer,
    };
  if (s.path === "/messages")
    return {
      status: 200,
      body: { messageId: "m-" + s.name } satisfies Inbox.MessageAnswer,
    };
  return { status: 204, body: null };
}

/** A diff's file, its patch over main's 8,000 characters. */
const LONG_FILE: CodeDiffFile = {
  path: "src/a.ts",
  oldPath: null,
  status: "modified",
  additions: 9000,
  deletions: 0,
  changes: 9000,
  binary: false,
  patch: "+".repeat(9000),
  sha: "b".repeat(40),
  hl: [],
};

/** RepoService's code surface, by action, for mona/kiosk. */
function codeAnswer(action: string): Answer {
  const ok = <A extends keyof CodeActions>(
    _action: A,
    value: CodeActions[A]["answer"],
  ): Answer => ({
    status: 200,
    body: { ok: true, value } satisfies CodeAnswered<CodeActions[A]["answer"]>,
  });
  switch (action) {
    case "blob":
      return {
        status: 200,
        body: "# kiosk",
        headers: { "x-githost-oid": "c".repeat(40), "x-githost-size": "9" },
      };
    case "tree":
      return ok("tree", {
        ref: "main",
        commit: "a".repeat(40),
        path: "src",
        entries: [],
        truncated: false,
        total: 0,
      });
    case "history":
      return ok("history", { commits: [], next: "k2", scanned: 3 });
    case "log":
      return ok("log", []);
    case "compare":
    case "diff":
      return ok(action, {
        base: "a",
        head: "b",
        mergeBase: null,
        files: [LONG_FILE],
        totalFiles: 1,
        commits: [],
        filesTruncated: false,
      });
    case "search":
      return ok("search", {
        total_count: 1,
        incomplete_results: false,
        items: [
          {
            repo: "mona/kiosk",
            path: "src/a.ts",
            sha: "d".repeat(40),
            language: "TypeScript",
            score: 1,
            matches: Array.from({ length: 7 }, (_, i) => ({
              line: i + 1,
              text: "kiosk ".repeat(100),
              ranges: [[0, 5]],
            })),
            match_lines: 7,
          },
        ],
        indexed: "a".repeat(40),
        behind: false,
      });
    default:
      return {
        status: 200,
        body: { refused: "not-found", message: "Not Found" } satisfies Refused,
      };
  }
}

/** Whose token a tool runs with here: only an agent says what it's on, or has a session to read. */
function callerOf(t: (typeof ALL_TOOLS)[number]) {
  if (CONNECTOR_TOOLS.includes(t) || VIEW_TOOLS.includes(t)) return "connector";
  return t.name === "status" ||
    t.name === "session" ||
    t.name === "status_since" ||
    t.name === "turn_end" ||
    t.name === "turn_rest" ||
    t.name === "keep_timers" ||
    t.name === "carry_question" ||
    t.name === "goal_done"
    ? "agent"
    : "person";
}

/**
 * What a tool asked of a Repo, without the read of the repository itself that follows an error (it
 * says whether the caller may be told the error: transport-ops.ts `unreadable`).
 */
const repoWork = (w: ReturnType<typeof fakeWorld>): readonly Sent[] =>
  w
    .repoCalls()
    .filter((c) => c.to === "repo" && !(c.method === "GET" && c.path === "/"));

/** What an agent's account was told of a question and its answer (asks-kit.ts). */
const goalCalls = (w: ReturnType<typeof fakeWorld>) =>
  w
    .repoCalls()
    .filter((c) => c.to === "account" && c.path.startsWith("/goal/"))
    .map(({ path, body }) => ({ path, body }));

/** A session of a client that draws views, which the views' tools are called in. */
async function viewSession(
  w: ReturnType<typeof fakeWorld>,
  token: string,
): Promise<string> {
  const r = await rpc(w, {
    token,
    method: "initialize",
    modern: false,
    params: {
      protocolVersion: "2025-06-18",
      clientInfo: { name: "x" },
      capabilities: { "io.modelcontextprotocol/ui": {} },
    },
  });
  return String(r.headers.get("mcp-session-id"));
}

describe("the tool table", () => {
  it("gives every tool a purpose and a bound of 1 to MAX_TOOL_BOUND, and a name no other tool its callers see has", () => {
    for (const t of ALL_TOOLS) {
      expect(t.purpose, t.name).toMatch(/^[a-z][a-z-]*$/);
      expect(t.bound, t.name).toBeGreaterThanOrEqual(1);
      expect(t.bound, t.name).toBeLessThanOrEqual(MAX_TOOL_BOUND);
      expect(t.description, t.name).not.toBe("");
    }
    for (const seen of [
      [...AGENT_TOOLS, ...SUPERVISOR_TOOLS],
      [...CONNECTOR_TOOLS, ...VIEW_TOOLS],
    ])
      expect(new Set(seen.map((t) => t.name)).size).toBe(seen.length);
    expect(Object.keys(VALID_ARGS).sort()).toEqual(
      [...new Set(ALL_TOOLS.map((t) => t.name))].sort(),
    );
  });

  it("says of each tool whether it only reads, so an app can ask less for those (githost#583)", () => {
    // These take no write from the caller's rate, and still change what's kept.
    const keeps = new Set(["ack_delivery", "recheck_deliveries"]);
    for (const t of ALL_TOOLS)
      expect([t.name, Reflect.get(t.annotations, "readOnlyHint")]).toEqual([
        t.name,
        !t.write && !keeps.has(t.name),
      ]);
  });

  it("makes at most a tool's bound in client calls, each with S(mcp, its purpose) on the caller's seal", async () => {
    // The views' tools need a connection that draws views, and a session: "the view tools" below.
    for (const t of ALL_TOOLS.filter((x) => !VIEW_TOOLS.includes(x))) {
      const w = fakeWorld({
        inbox: answerFor,
        reads: answerFor,
        repo: repoAnswer,
        tenant: tenantAnswer,
        project: projectAnswer,
        account: accountAnswer,
      });
      const { token } = w.accounts[callerOf(t)];
      const r = await callTool(w, token, t.name, argsFor(t));
      expect(at(r.body, "result", "isError"), t.name).toBeUndefined();
      const calls = w.repoCalls();
      expect(calls.length, t.name).toBeGreaterThanOrEqual(1);
      expect(calls.length, t.name).toBeLessThanOrEqual(t.bound);
      for (const c of calls.filter((x) => x.to !== "directory")) {
        const claim = await claimAt(c, c.to === "account" ? "auth" : "repo");
        expect([claim.iss, claim.on.id], t.name).toEqual([
          "mcp",
          callerOf(t) === "agent" ? SCOUT : PERSON.id,
        ]);
        expect([t.purpose, ...(t.otherPurposes ?? [])], t.name).toContain(
          claim.purpose,
        );
      }
    }
  });

  it("calls only routes that accept mcp's claim for that purpose, repo's and auth's", async () => {
    const refused: string[] = [];
    const checked = new Set<string>();
    for (const t of ALL_TOOLS.filter((x) => !VIEW_TOOLS.includes(x))) {
      const w = fakeWorld({
        inbox: answerFor,
        reads: answerFor,
        repo: repoAnswer,
        tenant: tenantAnswer,
        project: projectAnswer,
        account: accountAnswer,
      });
      const { connector, person, agent } = w.accounts;
      // Some tools call elsewhere for an agent than for a person, or for a person's connection.
      const ofAgents = AGENT_TOOLS.includes(t) || SUPERVISOR_TOOLS.includes(t);
      for (const { token } of [
        ...(CONNECTOR_TOOLS.includes(t) || PLUGIN_TOOLS.includes(t)
          ? [connector]
          : []),
        ...(ofAgents ? [person, agent] : []),
      ])
        await callTool(w, token, t.name, argsFor(t));
      const r = await refusedOf(t.name, w.repoCalls());
      // Each call's rate charge at the caller's Account, too.
      const charges = w.authCalls().filter((c) => c.to === "account");
      const charged = await refusedOf(t.name, charges);
      refused.push(...r.refused, ...charged.refused);
      for (const to of r.checked) checked.add(to);
    }
    expect(refused).toEqual([]);
    expect([...checked].toSorted()).toEqual([
      "account",
      "inbox",
      "project",
      "reads",
      "repo",
      "tenant",
    ]);
  });

  it("answers every tool a person's connection has, as its person", async () => {
    for (const t of [...CONNECTOR_TOOLS, ...VIEW_TOOLS, ...PLUGIN_TOOLS]) {
      const w = fakeWorld({
        inbox: answerFor,
        reads: answerFor,
        repo: repoAnswer,
        tenant: tenantAnswer,
        project: projectAnswer,
        account: accountAnswer,
      });
      const { token } = w.accounts.connector;
      // One that draws views, so theirs answers too; its call comes after, on a seal mcp holds
      // already, so the request is charged at the Account.
      const init = await rpc(w, {
        token,
        method: "initialize",
        modern: false,
        params: {
          protocolVersion: "2025-06-18",
          clientInfo: { name: "x" },
          capabilities: { "io.modelcontextprotocol/ui": {} },
        },
      });
      const each = [argsFor(t)];
      // A new one is written elsewhere than a change to one.
      if (t.name === "propose_program") each.push({ words: "A bird guide." });
      for (const args of each) {
        const r = await callTool(w, token, t.name, args, {
          modern: false,
          sessionId: String(init.headers.get("mcp-session-id")),
        });
        expect(at(r.body, "error"), t.name).toBeUndefined();
      }
    }
  });

  it("gives one answer, in every tool that takes a repository, when there's none to answer about", async () => {
    // Every tool that takes `repo`, a new one too: as it's called above, then with each argument
    // that names an account naming nobody, which a tool may answer without asking the Repo.
    const propertiesOf = (t: Tool): readonly (readonly [string, unknown])[] => {
      const p = t.inputSchema["properties"];
      return typeof p === "object" && p !== null ? Object.entries(p) : [];
    };
    const asked = ALL_TOOLS.filter((t) =>
      propertiesOf(t).some(([k]) => k === "repo"),
    );
    // These take `repo` instead of what argsFor gives.
    const instead: Readonly<Record<string, Readonly<Record<string, unknown>>>> =
      { projects: {}, statuses: {} };
    const gone: Answer = {
      status: 404,
      body: { type: "not-found", message: "Not Found" },
    };
    const refusedCode: Answer = {
      status: 200,
      body: { refused: "not-found", message: "Not Found" } satisfies Refused,
    };
    const differ: string[] = [];
    const answered: string[] = [];
    for (const t of asked) {
      const base = { ...(instead[t.name] ?? argsFor(t)), repo: "mona/kiosk" };
      const naming = propertiesOf(t).filter(
        ([k, p]) => k !== "repo" && JSON.stringify(p).includes("login"),
      );
      const variants = [
        base,
        ...naming.map(([k, p]) => ({
          ...base,
          [k]: at(p, "type") === "array" ? ["nobody"] : "nobody",
        })),
      ];
      for (const args of variants)
        // The Repo may refuse what it's sent before it looks at who's asking.
        for (const early of [false, true]) {
          const w = fakeWorld({
            inbox: answerFor,
            reads: (x) =>
              x.path.startsWith("/code/") ? refusedCode : answerFor(x),
            repo: (x) =>
              early && !(x.path === "/" && x.method === "GET")
                ? { status: 422, body: { message: "Validation Failed" } }
                : gone,
            // Who can get into a repository is its owner's Tenant's to say, which answers for one the caller can't read.
            tenant: (x) =>
              x.path.startsWith("/reach/people/") ? gone : tenantAnswer(x),
            // A Project adds an issue its Repo answers the caller for, and no other.
            project: (x) =>
              x.path === "/items" && x.method === "POST"
                ? gone
                : projectAnswer(x),
            account: accountAnswer,
          });
          const { token } = w.accounts[callerOf(t)];
          const sessionId = VIEW_TOOLS.includes(t)
            ? await viewSession(w, token)
            : undefined;
          const say = async (repo: string) => {
            const r = await callTool(
              w,
              token,
              t.name,
              { ...args, repo },
              sessionId === undefined ? {} : { sessionId, modern: false },
            );
            return JSON.stringify(r.body).replaceAll(repo, "<repo>");
          };
          const hidden = await say("mona/kiosk");
          const missing = await say("mona/nowhere");
          const which = t.name + " " + JSON.stringify(args);
          if (hidden !== missing)
            differ.push(which + "\n  " + hidden + "\n  " + missing);
          if (!missing.includes('"isError":true'))
            answered.push(which + "\n  " + missing);
        }
    }
    expect(asked.length).toBeGreaterThan(30);
    expect(differ).toEqual([]);
    expect(answered).toEqual([]);
  });

  it("keeps a tool's error back while the Repo can't say who reads it", async () => {
    const w = fakeWorld({
      repo: (x) =>
        x.path === "/" && x.method === "GET"
          ? { status: 503, body: { message: "Service Unavailable" } }
          : { status: 422, body: { message: "what only a reader is told" } },
    });
    const { token } = w.accounts.person;
    const r = await callTool(w, token, "issue", {
      repo: "mona/kiosk",
      number: 7,
    });
    const said = JSON.stringify(r.body);
    expect(at(r.body, "result", "isError")).toBe(true);
    expect(said).toContain("Part of githost isn't answering just now");
    expect(said).not.toContain("mona/kiosk isn't");
    expect(said).not.toContain("what only a reader is told");
    expect(said).not.toContain("no repository");
  });

  it("names a repository that isn't answering to whoever reads it, and to anybody else it isn't there (githost#787)", async () => {
    const say = async (
      tool: string,
      args: Readonly<Record<string, unknown>>,
      readable: readonly number[] | undefined,
    ) => {
      const w = fakeWorld({
        repo: () => {
          throw new Error("Durable Object storage: https://repo/internal");
        },
        tenant: (s) =>
          s.path === "/projects/standing" && readable !== undefined
            ? {
                status: 200,
                body: {
                  standing: "outside",
                  cap: null,
                  membersOnly: null,
                  unasked: [],
                  teams: [],
                  readable:
                    readable.length > 0 ? at(s.body, "repos") : readable,
                },
              }
            : { status: 503, body: { message: "Service Unavailable" } },
      });
      const r = await callTool(w, w.accounts.person.token, tool, args);
      return JSON.stringify(at(r.body, "result"));
    };
    const issue = (repo: string) => ({ repo, number: 7 });
    const reader = await say("issue", issue("mona/kiosk"), [1]);
    expect(reader).toContain("mona/kiosk isn't answering just now");
    expect(reader).not.toContain("https://repo");
    expect(reader).not.toContain("look before you send it again");
    const wrote = await say(
      "update_issue",
      { ...issue("mona/kiosk"), title: "Tides" },
      [1],
    );
    expect(wrote).toContain("look before you send it again");
    const hidden = await say("issue", issue("mona/kiosk"), []);
    const missing = await say("issue", issue("mona/nowhere"), []);
    expect(hidden.replaceAll("mona/kiosk", "<repo>")).toBe(
      missing.replaceAll("mona/nowhere", "<repo>"),
    );
    // Its owner's Tenant silent too: that something isn't answering, and not what.
    const unsure = await say("issue", issue("mona/kiosk"), undefined);
    expect(unsure).toContain("Part of githost isn't answering just now");
    expect(unsure).not.toContain("mona/kiosk");
  });

  it("says the Repo's own refusal, never to try again, to an agent whose person has no role there", async () => {
    const why =
      "ada/scout is capped by ada, who has no role here (whoever gives ada a role here unblocks it)";
    const w = fakeWorld({
      repo: () => ({ status: 403, body: { type: "forbidden", message: why } }),
    });
    const r = await callTool(w, w.accounts.agent.token, "commit_files", {
      repo: "mona/kiosk",
      message: "a",
      edits: [{ path: "a.md", content: "a", base: null }],
    });
    expect(at(r.body, "result", "structuredContent", "status")).toBe(403);
    expect(JSON.stringify(r.body)).toContain(why);
    expect(JSON.stringify(r.body)).not.toContain("try again");
  });

  it("says a wiki has no page yet only to who reads its repository", async () => {
    const w = fakeWorld({
      repo: (x) =>
        x.path === "/"
          ? { status: 200, body: { repo: {}, protects: [] } }
          : repoAnswer(x),
    });
    const r = await callTool(w, w.accounts.person.token, "wiki_pages", {
      repo: "mona/kiosk",
    });
    expect(at(r.body, "result", "isError")).toBeUndefined();
    expect(at(r.body, "result", "content", 0, "text")).toContain("no page yet");
  });

  it("keeps a Repo's own refusal for who reads the repository", async () => {
    const w = fakeWorld({
      repo: (x) =>
        x.path === "/"
          ? { status: 200, body: { repo: {}, protects: [] } }
          : { status: 404, body: { type: "not-found", message: "Not Found" } },
    });
    const r = await callTool(w, w.accounts.person.token, "issue", {
      repo: "mona/kiosk",
      number: 99,
    });
    expect(at(r.body, "result", "content", 0, "text")).toContain(
      "issue: 404 Not Found",
    );
  });

  it("lists only the registered tools a caller's kind sees", async () => {
    const w = fakeWorld();
    const names = async (token: string) => {
      const r = await rpc(w, { token, method: "tools/list" });
      const tools = at(r.body, "result", "tools");
      return Array.isArray(tools) ? tools.map((t) => at(t, "name")) : [];
    };
    // An agent's token, or a person's own: the agents' tools, then a supervisor's.
    const both = [...AGENT_TOOLS, ...SUPERVISOR_TOOLS].map((t) => t.name);
    expect(await names(w.accounts.agent.token)).toEqual(both);
    expect(await names(w.accounts.person.token)).toEqual(both);
    // A person's connection: its person's, as CONNECTOR_TOOLS names them (githost#583).
    expect(await names(w.accounts.connector.token)).toEqual(
      CONNECTOR_TOOLS.map((t) => t.name),
    );
    // In Claude Code, the plugin's few too, at the end: it refuses a plugin's call to a tool that isn't
    // listed (githost#287). By the name it gives on each request, or, before 2026, at initialize.
    const withPlugin = [...CONNECTOR_TOOLS, ...PLUGIN_TOOLS].map((t) => t.name);
    const named = async (name: string, modern: boolean) => {
      const { token } = w.accounts.connector;
      const clientInfo = { name, version: "2.1.354" };
      const init = modern
        ? undefined
        : await rpc(w, {
            token,
            method: "initialize",
            modern,
            params: { protocolVersion: "2025-11-25", clientInfo },
          });
      const r = await rpc(w, {
        token,
        method: "tools/list",
        modern,
        ...(init === undefined
          ? {
              params: {
                _meta: { "io.modelcontextprotocol/clientInfo": clientInfo },
              },
            }
          : { sessionId: String(init.headers.get("mcp-session-id")) }),
      });
      const tools = at(r.body, "result", "tools");
      return Array.isArray(tools) ? tools.map((t) => at(t, "name")) : [];
    };
    for (const modern of [true, false]) {
      expect(await named("claude-code", modern)).toEqual(withPlugin);
      expect(await named("another-app", modern)).toEqual(
        CONNECTOR_TOOLS.map((t) => t.name),
      );
    }
    // An agent's own session's tools are unknown to it.
    const r = await callTool(w, w.accounts.connector.token, "turn_end", {});
    expect(at(r.body, "error", "code")).toBe(-32602);
    // The plugin's answer to any connection, named or not: its person's deliveries, and that the
    // session is a person's.
    const whose = await callTool(w, w.accounts.connector.token, "session", {});
    expect(at(whose.body, "result", "structuredContent")).toEqual({
      agent: false,
      session: null,
    });
    const answered = fakeWorld({ inbox: answerFor });
    for (const name of ["take_delivery", "waiting_delivery", "ack_delivery"]) {
      const t = PLUGIN_TOOLS.find((x) => x.name === name);
      expect(t, name).toBeDefined();
      const c = await callTool(
        answered,
        answered.accounts.connector.token,
        name,
        t === undefined ? {} : argsFor(t),
      );
      expect(at(c.body, "error"), name).toBeUndefined();
      expect(at(c.body, "result", "isError"), name).toBeUndefined();
    }
  });
});

describe("each tool", () => {
  it("repos reads the merged reads and names each repository owner/name", async () => {
    const w = fakeWorld({ reads: answerFor });
    const r = await callTool(w, w.accounts.person.token, "repos", {
      limit: 500,
      after: "c0",
    });
    expect(w.repoCalls().map((s) => s.path)).toEqual([
      "/reads/repos?cursor=c0&limit=100",
    ]);
    expect(at(r.body, "result", "structuredContent")).toEqual({
      repositories: [{ full_name: "mona/kiosk", ...KIOSK }],
      next_after: "c1",
    });
    const bad = await callTool(w, w.accounts.person.token, "repos", {
      limit: 501,
    });
    expect(at(bad.body, "result", "isError")).toBe(true);
    expect(w.repoCalls()).toHaveLength(1);
  });

  it("repos with a repository says who can get in, how, and who can't use their role now", async () => {
    const LOOKOUT = SCOUT + 1;
    const RANGER = SCOUT + 2;
    const person = (
      accountId: number,
      role: Tenant.Reach.Role | null,
      over: Partial<Tenant.Reach.Person> = {},
    ): Tenant.Reach.Person => ({
      accountId,
      role,
      sources: [{ kind: "direct", role: role ?? "write" }],
      refs: null,
      paths: null,
      limitedBy: null,
      ...over,
    });
    const answer = (trimmed: boolean): Tenant.Reach.PeopleByRoleAnswer => ({
      groups: [
        {
          role: "admin",
          people: [
            person(PERSON.id, "admin", {
              sources: [{ kind: "owner", role: "admin" }],
            }),
            person(LOOKOUT, "admin", {
              sources: [{ kind: "all", role: "admin" }],
            }),
          ],
          next: null,
          total: 2,
        },
        {
          role: "write",
          people: [
            person(102, "write", {
              // A limit on what they were given does nothing while a team lets them write.
              sources: [
                { kind: "team", team: "crew", role: "write" },
                { kind: "direct", role: "write" },
              ],
              refs: ["refs/heads/docs"],
              paths: ["docs/**"],
            }),
            // Retired, and still saving its work: it can push until that's done.
            person(RANGER, "write", { refs: ["refs/heads/log"], saving: true }),
          ],
          next: "0.102.hubot",
          total: 32,
        },
        {
          role: "read",
          // Retired and done.
          people: [person(RANGER, "read")],
          next: null,
          total: 1,
        },
        {
          role: null,
          people: [
            person(SCOUT, null, { limitedBy: { accountId: 102, role: null } }),
          ],
          next: null,
          total: 1,
        },
      ],
      everywhere: 1,
      shutOut: [],
      trimmed,
    });
    const w = fakeWorld({
      reads: answerFor,
      tenant: () => ({ status: 200, body: answer(false) }),
    });
    const r = await callTool(w, w.accounts.person.token, "repos", {
      repo: "mona/kiosk",
    });
    expect(
      w.repoCalls().flatMap((c) => (c.to === "directory" ? [] : [c.path])),
    ).toEqual(["/reach/people/by-role?repoId=501&limit=100"]);
    expect(w.repoCalls()).toHaveLength(3);
    const said = at(r.body, "result", "structuredContent");
    expect(said).toMatchObject({
      full_name: "mona/kiosk",
      access: [
        {
          login: "mona",
          access: "admin",
          how: [{ by: "owns it", access: "admin" }],
        },
        {
          login: "mona/lookout",
          access: "admin",
          how: [
            { by: "a role on all of mona's repositories", access: "admin" },
          ],
          off: "stopped",
        },
        {
          login: "hubot",
          access: "write",
          how: [
            { by: "through the team crew", access: "write" },
            { by: "given by name", access: "write" },
          ],
        },
        {
          login: "mona/ranger",
          access: "write",
          only_refs: ["refs/heads/log"],
          until: "retired, and keeps this role until its work is saved",
        },
        {
          login: "mona/scout",
          access: "none",
          limited_by: { login: "hubot", access: "none" },
        },
      ],
      next: { write: "0.102.hubot" },
    });
    expect(at(said, "withheld")).toBeUndefined();
    const hubot = at(said, "access", 2);
    expect(at(hubot, "only_refs")).toBeUndefined();
    expect(at(hubot, "only_paths")).toBeUndefined();
    expect(at(said, "access", 3, "off")).toBeUndefined();
    // Its owner's Tenant takes the claim it's asked with, from a person's own connection as well.
    await callTool(w, w.accounts.connector.token, "repos", {
      repo: "mona/kiosk",
    });
    expect((await refusedOf("repos", w.repoCalls())).refused).toEqual([]);
    expect(JSON.stringify(r.body)).toContain(
      "Who can get into mona/kiosk, by role: admin: mona, 1 that can't use it now; write: hubot, mona/ranger, 30 not on this page; held to nothing: mona/scout.",
    );

    // More of one role, and a reader who isn't shown everybody is told so.
    const t = fakeWorld({
      reads: answerFor,
      tenant: () => ({ status: 200, body: answer(true) }),
    });
    const more = await callTool(t, t.accounts.person.token, "repos", {
      repo: "mona/kiosk",
      role: "write",
      after: "0.102.hubot",
      limit: 10,
    });
    expect(
      t.repoCalls().flatMap((c) => (c.to === "directory" ? [] : [c.path])),
    ).toEqual([
      "/reach/people/by-role?repoId=501&role=write&after=0.102.hubot&limit=10",
    ]);
    expect(
      String(at(more.body, "result", "structuredContent", "withheld")),
    ).toContain("not who has one through mona");
  });

  it("repos leaves who may ask to the repository's owner, and asks nothing for a call it can't take", async () => {
    const w = fakeWorld({
      reads: answerFor,
      repo: repoAnswer,
      tenant: (x) =>
        x.path.startsWith("/reach/people/")
          ? {
              status: 403,
              body: {
                type: "forbidden",
                message:
                  "Must have push access to view repository collaborators.",
              },
            }
          : {
              // Whether they read it, asked before they're told why.
              status: 200,
              body: {
                standing: "member",
                cap: null,
                membersOnly: null,
                unasked: [],
                teams: [],
                readable: [501],
              },
            },
    });
    const { token } = w.accounts.person;
    const r = await callTool(w, token, "repos", { repo: "mona/kiosk" });
    expect(at(r.body, "result", "isError")).toBe(true);
    expect(JSON.stringify(r.body)).toContain("Must have push access");
    const before = w.repoCalls().length;
    for (const args of [
      { role: "write" },
      { repo: "mona/kiosk", role: "boss" },
      { repo: "mona/kiosk", after: "0.102.hubot" },
      { repo: "kiosk" },
    ]) {
      const bad = await callTool(w, token, "repos", args);
      expect(at(bad.body, "result", "isError"), JSON.stringify(args)).toBe(
        true,
      );
    }
    expect(w.repoCalls()).toHaveLength(before);
  });

  it("status says it at the agent's home, indexed by the first issue its words name, as the agent reads it", async () => {
    const w = fakeWorld({
      reads: answerFor,
      tenant: tenantAnswer,
      repo: repoAnswer,
    });
    const agent = w.accounts.agent.token;
    const r = await callTool(w, agent, "status", {
      text: "Moving the carriers for mona/kiosk#7, then #9",
    });
    expect(at(r.body, "result", "structuredContent")).toEqual({
      says: "Said. People with access to mona/kiosk can read this.",
      id: 4,
      at: "2026-12-03T00:00:00.000Z",
      readers: "People with access to mona/kiosk can read this.",
    });
    expect(
      w.repoCalls().map((s) => [s.name, s.method, s.path, s.body]),
    ).toEqual([
      [
        "",
        "POST",
        "/reads/readable",
        { names: [{ owner: "mona", name: "kiosk" }] },
      ],
      [
        "t101",
        "POST",
        "/statuses",
        {
          text: "Moving the carriers for mona/kiosk#7, then #9",
          issue: { repoId: 501, repo: "mona/kiosk", number: 7 },
          copies: [],
        },
      ],
      [
        "r501",
        "POST",
        "/statuses",
        {
          homeId: 101,
          statusId: 4,
          at: Date.UTC(2026, 11, 3),
          text: "Moving the carriers",
          issue: { number: 7 },
          first: null,
        },
      ],
    ]);
    // The sentence is enough: one call.
    await callTool(w, agent, "status", { text: "On it" });
    expect(w.repoCalls()).toHaveLength(4);
    expect(w.repoCalls().at(-1)?.body).toEqual({
      text: "On it",
      issue: null,
      copies: [],
    });
  });

  it("status gives a copy to every repository its words name that the agent reads, 5 in all, and says who reads it in each", async () => {
    // mona/r1 to mona/r6 are readable, beside mona/kiosk; mona/hidden isn't, so nothing is said of it.
    const repos = [
      KIOSK,
      ...[1, 2, 3, 4, 5, 6].map((n) => ({
        ...KIOSK,
        repoId: 600 + n,
        name: "r" + String(n),
      })),
    ];
    const readers: Record<string, Answer> = {
      r501: {
        status: 201,
        body: {
          visibility: "private",
          open: false,
          shown: true,
        } satisfies Said.Readers,
      },
      r601: {
        status: 201,
        body: {
          visibility: "public",
          open: true,
          shown: true,
        } satisfies Said.Readers,
      },
      r602: { status: 403, body: { type: "no-role", message: "no" } },
      r603: {
        status: 201,
        body: {
          visibility: "private",
          open: false,
          shown: false,
        } satisfies Said.Readers,
      },
      r604: { status: 503, body: {} },
    };
    const text =
      "On mona/kiosk#8, for mona/hidden, mona/R1#2, mona/r2, mona/r3, mona/r4#3, mona/r5 and mona/r6";
    const w = fakeWorld({
      reads: () => ({
        status: 200,
        body: {
          ...ALL_READ,
          found: repos.map((repo) => ({ asked: "mona/" + repo.name, repo })),
        } satisfies Reads.ReadableAnswer,
      }),
      tenant: tenantAnswer,
      repo: (x) => readers[x.name] ?? repoAnswer(x),
    });
    const r = await callTool(w, w.accounts.agent.token, "status", {
      text,
    });
    expect(at(r.body, "result", "structuredContent", "readers")).toBe(
      "People with access to mona/kiosk can read this. It's shown to everyone who can read mona/r1 too. mona/r4 didn't answer, so take it that whoever can read it can read this.",
    );
    const first = { repoId: 501, repo: "mona/kiosk", number: 8 };
    expect(w.repoCalls().find((x) => x.name === "t101")?.body).toMatchObject({
      issue: first,
      copies: [601, 602, 603, 604],
    });
    expect(
      w
        .repoCalls()
        .filter((x) => x.name.startsWith("r"))
        .map((x) => [x.name, at(x.body, "issue"), at(x.body, "first")]),
    ).toEqual([
      ["r501", { number: 8 }, null],
      ["r601", { number: 2 }, first],
      ["r602", null, first],
      ["r603", null, first],
      ["r604", { number: 3 }, first],
    ]);
  });

  it("status takes text and nothing else", async () => {
    const w = fakeWorld({
      reads: answerFor,
      tenant: tenantAnswer,
      repo: repoAnswer,
    });
    const r = await callTool(w, w.accounts.agent.token, "status", {
      text: "On it",
      mood: "ok",
    });
    expect(at(r.body, "result", "isError")).toBe(true);
    expect(JSON.stringify(r.body)).toContain(
      "no argument mood: this tool takes text",
    );
    expect(w.repoCalls()).toHaveLength(0);
  });

  it("status says who reads it where the repository refuses the copy, and never that it's private where it didn't answer", async () => {
    const readers = async (answer: Answer): Promise<unknown> => {
      const w = fakeWorld({
        reads: answerFor,
        tenant: tenantAnswer,
        repo: () => answer,
      });
      const r = await callTool(w, w.accounts.agent.token, "status", {
        text: "On mona/kiosk#7",
      });
      expect(at(r.body, "result", "isError")).toBeUndefined();
      return at(r.body, "result", "structuredContent", "readers");
    };
    const refused = (type: string): Answer => ({
      status: 403,
      body: { type, message: "no" },
    });
    expect(await readers(refused("no-role"))).toBe(
      "Those you answer to can read it, and so can the agents beside you and the ones you made that can read mona/kiosk. It isn't on the issue: you have no role in mona/kiosk.",
    );
    expect(await readers(refused("forbidden"))).toBe(
      "Those you answer to can read it, and so can the agents beside you and the ones you made that can read mona/kiosk. It isn't on the issue: you can't comment in mona/kiosk.",
    );
    expect(await readers({ status: 503, body: {} })).toBe(
      "mona/kiosk didn't answer, so take it that whoever can read mona/kiosk can read this.",
    );
  });

  it("remove_status asks the agent's home, or the repository when one is named", async () => {
    const w = fakeWorld({ tenant: tenantAnswer, repo: repoAnswer });
    const { agent, person } = w.accounts;
    await callTool(w, agent.token, "remove_status", { id: 4 });
    await callTool(w, person.token, "remove_status", {
      id: 4,
      agent: "mona/scout",
    });
    await callTool(w, person.token, "remove_status", {
      id: 4,
      agent: "mona/scout",
      repo: "mona/kiosk",
    });
    expect(
      w
        .repoCalls()
        .filter((s) => s.to !== "directory")
        .map((s) => [s.name, s.method, s.path]),
    ).toEqual([
      ["t101", "DELETE", "/statuses/4"],
      ["t101", "DELETE", "/statuses/4"],
      ["r501", "DELETE", "/statuses/101/4"],
    ]);
    const nobody = await callTool(w, person.token, "remove_status", { id: 4 });
    expect(at(nobody.body, "result", "isError")).toBe(true);
  });

  it("status takes a #7 alone as in the one repository named only when it's known that no goal names one", async () => {
    const issue = { repoId: 501, repo: "mona/kiosk", number: 7 };
    const refused = (status: number, type: string): Answer => ({
      status,
      body: { type, message: "no" },
    });
    const holding = (over: Partial<Session.View>): Answer => ({
      status: 200,
      body: { ...SCOUT_SESSION, ...over } satisfies Session.View,
    });
    const taken =
      "People with access to mona/kiosk can read this. Your #7 was taken as mona/kiosk#7, the one repository you named that you can read. If you meant another, remove_status takes this back.";
    for (const [name, session, about] of [
      ["no session", refused(404, "no-session"), issue],
      ["no goal", holding({ goal: null }), issue],
      ["words alone", holding({ goal: { text: "Tidy up" } }), issue],
      ["not read", refused(503, "unavailable"), null],
      ["not found otherwise", refused(404, "not-found"), null],
      ["ended", holding({ endedAt: 1 }), null],
    ] as const) {
      const w = fakeWorld({
        account: (c) => (c.path === "/session" ? session : accountAnswer(c)),
        reads: answerFor,
        tenant: tenantAnswer,
        repo: repoAnswer,
      });
      const { body } = await callTool(w, w.accounts.agent.token, "status", {
        text: "Opened PR #7 on mona/kiosk",
      });
      const kept = w.repoCalls().filter((c) => c.path === "/statuses");
      expect(at(kept[0]?.body, "issue"), name).toEqual(about);
      expect(kept, name).toHaveLength(about === null ? 1 : 2);
      const readers = at(body, "result", "structuredContent", "readers");
      if (about === null) expect(readers, name).not.toMatch(/was taken as/);
      else expect(readers, name).toBe(taken);
    }
  });

  it("status reads a #12 alone as the goal's repository's, one unseen indexes nothing, and a person is refused", async () => {
    const w = fakeWorld({
      account: accountAnswer,
      // Only mona/kiosk is seen.
      reads: (c) =>
        c.path === "/reads/readable" &&
        JSON.stringify(c.body).includes('"kiosk"')
          ? answerFor(c)
          : {
              status: 200,
              body: { ...ALL_READ, found: [] } satisfies Reads.ReadableAnswer,
            },
      tenant: tenantAnswer,
      repo: repoAnswer,
    });
    const said = async (
      args: Record<string, unknown>,
      who: "agent" | "person" = "agent",
    ) => (await callTool(w, w.accounts[who].token, "status", args)).body;
    expect(
      at(await said({ text: "On it" }, "person"), "result", "isError"),
    ).toBe(true);
    expect(w.repoCalls()).toEqual([]);
    // #7 alone: the session's goal is mona/kiosk#7, so it's mona/kiosk's.
    await said({ text: "Retrying the carriers (#7)" });
    const saidTo = () =>
      w
        .repoCalls()
        .filter((c) => c.name === "t101")
        .at(-1)?.body;
    expect(
      w.repoCalls().some((c) => c.path === "/session" && c.method === "GET"),
    ).toBe(true);
    expect(saidTo()).toEqual({
      text: "Retrying the carriers (#7)",
      issue: { repoId: 501, repo: "mona/kiosk", number: 7 },
      copies: [],
    });
    // A repository it can't see: the words stand, indexed by nothing.
    await said({ text: "Reading mona/secret#2" });
    expect(saidTo()).toEqual({
      text: "Reading mona/secret#2",
      issue: null,
      copies: [],
    });
    // Not a reference: inside a word, a path or a URL.
    await said({
      text: "Fixed the C# build at https://x.dev/a#3 and in a/b/c#4",
    });
    expect(saidTo()).toMatchObject({ issue: null });
  });

  it("statuses reads the caller's own agents', one agent's, or those under an account", async () => {
    const w = fakeWorld({ tenant: tenantAnswer });
    const { agent, person } = w.accounts;
    const r = await callTool(w, person.token, "statuses", {
      agent: "mona/scout",
      before: 9,
    });
    expect(at(r.body, "result", "structuredContent")).toEqual({
      statuses: [
        {
          id: 4,
          at: "2026-12-03T00:00:00.000Z",
          agent: "mona/scout",
          text: "Moving the carriers",
          issue: "mona/kiosk#7",
          session: null,
          session_now: null,
        },
      ],
      next: 4,
    });
    await callTool(w, agent.token, "statuses", {});
    await callTool(w, person.token, "statuses", {});
    await callTool(w, person.token, "statuses", { under: "mona/scout" });
    await callTool(w, person.token, "statuses", { under: "mona" });
    const id = String(SCOUT);
    expect(
      w
        .repoCalls()
        .filter((s) => s.to === "tenant")
        .map((s) => [s.name, s.path]),
    ).toEqual([
      ["t101", "/statuses?accountId=" + id + "&before=9&limit=30"],
      ["t101", "/statuses?creatorId=" + id + "&limit=30"],
      ["t101", "/statuses?limit=30"],
      ["t101", "/statuses?creatorId=" + id + "&limit=30"],
      ["t101", "/statuses?limit=30"],
    ]);
  });

  it("statuses leaves out an issue whose repository the caller doesn't read, and keeps the words", async () => {
    const w = fakeWorld({
      reads: answerFor,
      tenant: () => ({
        status: 200,
        body: {
          statuses: [
            SAID,
            {
              ...SAID,
              id: 3,
              text: "In the den",
              issue: { repoId: 900, repo: "hubot/den", number: 1 },
            },
          ],
          next: null,
        },
      }),
    });
    const r = await callTool(w, w.accounts.person.token, "statuses", {});
    expect(at(r.body, "result", "structuredContent")).toMatchObject({
      statuses: [
        { id: 4, issue: "mona/kiosk#7" },
        { id: 3, text: "In the den", issue: null },
      ],
    });
    expect(JSON.stringify(r.body)).not.toContain("hubot/den");
  });

  it("statuses under an agent's own maker reads those beside it, without what it can't read", async () => {
    const w = fakeWorld({
      reads: answerFor,
      tenant: () => ({
        status: 200,
        body: {
          statuses: [
            SAID,
            {
              ...SAID,
              id: 3,
              text: "A secret",
              issue: { repoId: 900, repo: "hubot/den", number: 1 },
            },
          ],
          next: 3,
          readsIssues: true,
        } satisfies Tenant.Status.Beside,
      }),
    });
    const r = await callTool(w, w.accounts.agent.token, "statuses", {
      under: "mona",
    });
    expect(
      w
        .repoCalls()
        .filter((s) => s.to !== "directory")
        .map((s) => [s.name, s.path]),
    ).toEqual([
      ["t101", "/statuses/beside?limit=30"],
      ["", "/reads/readable"],
      // Which of the shown statuses' issues it reads.
      ["", "/reads/readable"],
    ]);
    expect(at(r.body, "result", "structuredContent")).toMatchObject({
      statuses: [{ text: "Moving the carriers" }],
      next: 3,
    });
    expect(JSON.stringify(r.body)).not.toContain("A secret");
  });

  it("statuses with a repository reads what each agent last said there, for whoever reads it", async () => {
    const w = fakeWorld({
      repo: (s) =>
        s.path.startsWith("/statuses")
          ? {
              status: 200,
              body: {
                statuses: [
                  {
                    homeId: 101,
                    statusId: 4,
                    agentId: SCOUT,
                    at: Date.UTC(2026, 11, 3),
                    text: "Moving the carriers",
                    issue: { number: 7 },
                    first: null,
                    removed: null,
                  },
                ],
                next: 4,
              } satisfies Said.List,
            }
          : repoAnswer(s),
    });
    const { agent } = w.accounts;
    const r = await callTool(w, agent.token, "statuses", {
      repo: "mona/kiosk",
      before: 9,
    });
    expect(
      w
        .repoCalls()
        .filter((s) => s.to === "repo")
        .map((s) => [s.name, s.path]),
    ).toEqual([["r501", "/statuses?newest=true&before=9&limit=30"]]);
    expect(at(r.body, "result", "structuredContent")).toEqual({
      statuses: [
        {
          id: 4,
          at: "2026-12-03T00:00:00.000Z",
          agent: "mona/scout",
          text: "Moving the carriers",
          issue: "mona/kiosk#7",
        },
      ],
      next: 4,
    });
    const both = await callTool(w, agent.token, "statuses", {
      repo: "mona/kiosk",
      under: "mona",
    });
    expect(at(both.body, "result", "isError")).toBe(true);
  });

  it("notifications reads the caller's own Inbox, 50 a page, filtered by reason, on by cursor", async () => {
    const w = fakeWorld({ inbox: answerFor });
    const r = await callTool(w, w.accounts.person.token, "notifications", {
      reason: "watch",
      all: true,
    });
    // The Inbox's page, then one directory batch for the names in it.
    expect(w.repoCalls().map((s) => [s.name, s.method, s.path])).toEqual([
      ["i101", "GET", "/threads?all=true&limit=50"],
      ["", "BATCH", "1"],
    ]);
    // As docs/api/v3.md's GET /notifications names them (`id`, `updated_at`, `watch.id`), with the
    // repository by its full name, as every tool names one.
    const out = at(r.body, "result", "structuredContent");
    expect(out).toMatchObject({
      threads: [
        {
          id: "1",
          repo: "mona/kiosk",
          reason: "watch",
          unread: false,
          updated_at: "2026-12-03T00:00:00Z",
          last_read_at: null,
          watch: {
            id: "agents-md",
            ref: "refs/heads/main",
            before: "a".repeat(40),
            after: "b".repeat(40),
            paths: ["AGENTS.md"],
            total: 1,
          },
        },
      ],
      next: "n",
    });
    expect(Object.keys(at(out, "threads", 0) as object)).not.toContain(
      "threadId",
    );
    // What the Inbox kept back is passed on.
    const held = fakeWorld({
      inbox: () => ({
        status: 200,
        body: {
          threads: [],
          next: null,
          withheld: ["issues"],
        } satisfies Inbox.ThreadsAnswer,
      }),
    });
    const quiet = await callTool(
      held,
      held.accounts.person.token,
      "notifications",
      {},
    );
    expect(at(quiet.body, "result", "structuredContent")).toEqual({
      threads: [],
      next: null,
      withheld: ["issues"],
    });
    // `next` reads on, a smaller page if asked.
    await callTool(w, w.accounts.person.token, "notifications", {
      cursor: "n",
      limit: 10,
    });
    const inboxCalls = () => w.repoCalls().filter((s) => s.to === "inbox");
    expect(inboxCalls().at(-1)?.path).toBe("/threads?cursor=n&limit=10");
    const later = await callTool(w, w.accounts.person.token, "notifications", {
      page: 2,
    });
    expect(at(later.body, "result", "isError")).toBe(true);
    expect(inboxCalls()).toHaveLength(2);
  });

  it("read_notification marks one thread read, and refuses an id that isn't one", async () => {
    const w = fakeWorld({ inbox: answerFor });
    const r = await callTool(w, w.accounts.agent.token, "read_notification", {
      id: 12,
    });
    expect(w.repoCalls().map((s) => [s.name, s.method, s.path])).toEqual([
      ["i1099511627777", "POST", "/threads/12/read"],
    ]);
    expect(at(r.body, "result", "structuredContent")).toEqual({
      says: "marked read",
      read: "12",
    });
    const bad = await callTool(w, w.accounts.agent.token, "read_notification", {
      id: "x",
    });
    expect(at(bad.body, "result", "structuredContent", "error")).toBe(
      "id is required: the thread's id",
    );
  });

  it("take_delivery hands githost's plugin a delivery it reads, a message whole with its sender", async () => {
    const taken: Inbox.TakeAnswer = {
      delivery: {
        deliveryId: "0123456789ab",
        more: 1,
        leaseUntil: 0,
        threads: [
          {
            threadId: 4,
            repo: null,
            subject: {
              type: "Message",
              title: "Purge on delete",
              url: "/agents/mona/scout",
            },
            reason: "message",
            unread: true,
            updatedAt: 0,
            lastReadAt: null,
            actor: { accountId: SCOUT, kind: "Bot", ownerId: PERSON.id },
            relation: "tree",
            role: null,
            retiredMentionId: null,
            watch: null,
            reach: "now",
            change: {
              by: [SCOUT],
              items: [{ kind: "message", text: "Purge on delete, please." }],
              text: "message",
            },
            text: "Purge on delete, please.",
          },
        ],
      },
    };
    const w = fakeWorld({ inbox: () => ({ status: 200, body: taken }) });
    const r = await callTool(w, w.accounts.agent.token, "take_delivery", {});
    const d = parseDelivery(at(r.body, "result", "structuredContent"));
    expect(d?.id).toBe("0123456789ab");
    expect(d?.more).toBe(1);
    expect(d?.lines).toMatchObject([
      {
        thread: "4",
        reason: "message",
        subject: { type: "message", repo: "" },
        change: "message by mona/scout",
        reach: "now",
        message: {
          from: "mona/scout",
          kind: "agent",
          yourPerson: false,
          otherOwner: false,
          text: "Purge on delete, please.",
        },
      },
    ]);
    // Its own message to itself answers nothing. Anybody else's ends what it had asked them: its account hears
    // who wrote (githost#157).
    expect(goalCalls(w)).toEqual([]);
    const hers = fakeWorld({
      inbox: () => ({
        status: 200,
        body: {
          delivery: {
            ...taken.delivery,
            threads: taken.delivery?.threads.map((t) => ({
              ...t,
              actor: { accountId: PERSON.id, kind: "User", ownerId: null },
              updatedAt: 9,
            })),
          },
        },
      }),
    });
    await callTool(hers, hers.accounts.agent.token, "take_delivery", {});
    expect(goalCalls(hers)).toEqual([
      {
        path: "/goal/answered",
        body: {
          wrote: [{ by: PERSON.id, at: 9, on: null }],
          asked: [],
          goalAt: null,
        },
      },
    ]);
    const none = fakeWorld({ inbox: answerFor });
    const empty = await callTool(
      none,
      none.accounts.agent.token,
      "take_delivery",
      {},
    );
    expect(
      parseDelivery(at(empty.body, "result", "structuredContent")),
    ).toBeNull();
  });

  it("take_delivery hands a yes to a command over with the whole command, which the message only begins (githost#1004)", async () => {
    const ID = "0123456789abcdef0123";
    const begins = "Allowed, once, until tomorrow: `make …`.";
    const take = async (
      messageId: string,
      status = 200,
      folder: string | null = null,
      command = "make deploy &&\n  echo '```'",
    ): Promise<unknown[]> => {
      const thread: Inbox.Thread = {
        threadId: 4,
        repo: null,
        subject: {
          type: "Message",
          id: messageId,
          title: "Allowed",
          url: "/agents/mona/scout",
        },
        reason: "message",
        unread: true,
        updatedAt: 9,
        lastReadAt: null,
        actor: { accountId: PERSON.id, kind: "User", ownerId: null },
        relation: "person",
        role: null,
        retiredMentionId: null,
        watch: null,
        reach: "now",
        change: { by: [PERSON.id], items: [], text: "message" },
        text: begins,
      };
      const w = fakeWorld({
        inbox: () => ({
          status: 200,
          body: {
            delivery: {
              deliveryId: "0123456789ab",
              more: 0,
              leaseUntil: 0,
              threads: [thread],
            },
          },
        }),
        account: (s) =>
          s.path === "/questions/allowed"
            ? {
                status,
                body: {
                  allowed: [
                    {
                      id: ID,
                      tool: "Bash",
                      input: JSON.stringify({
                        command,
                        description: "Deploy",
                        timeout: 9,
                      }),
                      folder,
                    },
                  ],
                },
              }
            : { status: 204, body: null },
      });
      const r = await callTool(w, w.accounts.agent.token, "take_delivery", {});
      const d = parseDelivery(at(r.body, "result", "structuredContent"));
      return [
        d?.lines[0]?.message?.text,
        w.repoCalls().filter((c) => c.path === "/questions/allowed").length,
      ];
    };
    expect(await take(ID + "a")).toEqual([
      begins +
        "\n\nThe whole command:\n\n````\nmake deploy &&\n  echo '```'\n````\n\n" +
        "The yes is for exactly this, with `timeout: 9`. If you've done part of it since, run only what's left: where that needs a yes, your person is asked about it.",
      1,
    ]);
    // As it stands it goes to the folder the yes is for: a small model runs what's in the block, wherever it woke.
    expect((await take(ID + "a", 200, "/srv/harbor", "npm run tides"))[0]).toBe(
      begins +
        "\n\nRun it with this one command, which goes to its folder first. Add nothing to it, and do anything else in a step of its own:\n\n```\ncd /srv/harbor && npm run tides\n```\n\n" +
        "The yes is for exactly this, with `timeout: 9`. If you've done part of it since, run only what's left: where that needs a yes, your person is asked about it.",
    );
    // One line can't say it.
    expect((await take(ID + "a", 200, "/srv/harbor"))[0]).toContain(
      'The yes is for exactly this, with `timeout: 9`, in the folder "/srv/harbor". You may be in another folder now: go to that one first, with a `cd` in a step by itself. If you',
    );
    // Its account can't say: the message is handed over as it is.
    expect(await take(ID + "a", 500)).toEqual([begins, 1]);
    // Over by now, or another message altogether.
    expect(await take("f".repeat(20) + "a")).toEqual([begins, 1]);
    expect(await take(ID + "b")).toEqual([begins, 0]);
  });

  it("ack_delivery acks the delivery; watches lists the caller's watches", async () => {
    const w = fakeWorld({ inbox: answerFor });
    const acked = await callTool(w, w.accounts.agent.token, "ack_delivery", {
      id: "0123456789ab",
    });
    expect(at(acked.body, "result", "structuredContent")).toEqual({
      acked: true,
    });
    const listed = await callTool(w, w.accounts.agent.token, "watches", {});
    // As docs/api/v3.md's GET /user/watches names them (`id`, `last_rang_at`), with the repository
    // by its full name.
    expect(at(listed.body, "result", "structuredContent")).toEqual({
      watches: [
        {
          repo: "mona/kiosk",
          id: "agents-md",
          url: "http://localhost:7800/api/v3/repos/mona/kiosk/watches/agents-md",
          paths: ["AGENTS.md"],
          ref: null,
          branch: null,
          created_at: "2026-12-01T00:00:00Z",
          updated_at: "2026-12-02T00:00:00Z",
          last_rang_at: "2026-12-03T00:00:00Z",
        },
      ],
      next: false,
    });
    expect(w.repoCalls().map((s) => [s.method, s.path])).toEqual([
      ["POST", "/deliveries/0123456789ab/ack"],
      ["GET", "/watches?limit=100"],
      ["BATCH", "1"],
    ]);
  });

  it("answers a Domain's refusal as a tool error the model can act on", async () => {
    const w = fakeWorld({
      inbox: () => ({
        status: 404,
        body: { type: "not-found", message: "No such thread" },
      }),
    });
    const r = await callTool(w, w.accounts.agent.token, "read_notification", {
      id: "9",
    });
    expect([
      r.status,
      at(r.body, "result", "isError"),
      at(r.body, "result", "structuredContent"),
    ]).toEqual([
      200,
      true,
      { status: 404, error: "No such thread", type: "not-found" },
    ]);
  });
});

describe("the issue tools", () => {
  it("issue reads the page in one Repo call, names its people, and marks its notification read", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const r = await callTool(w, w.accounts.person.token, "issue", {
      repo: "Mona/Kiosk",
      number: 7,
    });
    expect(w.repoCalls().map((s) => [s.to, s.name, s.method])).toEqual([
      ["directory", "", "BATCH"],
      ["repo", "r501", "GET"],
      ["repo", "r501", "GET"],
      ["repo", "r501", "GET"],
      ["repo", "r501", "GET"],
      // Who was given it, from its owner's home, which is the caller's own.
      ["tenant", "t101", "GET"],
      ["directory", "", "BATCH"],
      ["inbox", "i101", "POST"],
    ]);
    expect(w.repoCalls()[7]?.body).toEqual({
      subjects: [{ repoId: 501, type: "Issue", number: 7 }],
      // When the page was read: what comes after it stays unread.
      asOf: expect.any(Number) as unknown,
    });
    const out = at(r.body, "result", "structuredContent");
    expect(at(out, "issue", "author")).toBe("mona");
    expect(at(out, "issue", "assignees")).toEqual(["mona/scout"]);
    expect(at(out, "issue", "url")).toMatch(/\/mona\/kiosk\/issues\/7$/);
    expect(at(out, "timeline", "items")).toEqual([
      {
        kind: "comment",
        id: 9,
        author: "hubot",
        body: "Seen it too.",
        created_at: "2026-12-02T00:00:00.000Z",
        updated_at: null,
      },
    ]);
    // A slice from past its newest item reads what's new (here nothing), so it marks it read too:
    // that's how an agent reads an issue it has read before (hooks-inbox's, #96).
    const later = fakeWorld({ repo: repoAnswer });
    const past = await callTool(later, later.accounts.person.token, "issue", {
      repo: "mona/kiosk",
      number: 7,
      from: 20,
    });
    expect(later.repoCalls().map((s) => s.to)).toEqual([
      "directory",
      "repo",
      "repo",
      "directory",
      "inbox",
    ]);
    expect(at(past.body, "result", "structuredContent", "timeline")).toEqual({
      total: 1,
      from: 20,
      items: [],
    });
    // An offset into a timeline short enough to come whole answers from that item on, not nothing.
    const again = fakeWorld({ repo: repoAnswer });
    const start = await callTool(again, again.accounts.person.token, "issue", {
      repo: "mona/kiosk",
      number: 7,
      from: 0,
    });
    expect(at(start.body, "result", "structuredContent", "timeline")).toEqual({
      total: 1,
      from: 0,
      items: [at(out, "timeline", "items", 0)],
    });
  });

  it("issue answers from a comment on, without the body its reader has (githost#98)", async () => {
    // 60 comments, 101 to 160: the page carries its first and last 20.
    const comments = (from: number, to: number): unknown[] => {
      const page = repoAnswer({
        to: "repo",
        name: "r501",
        method: "GET",
        path: "/issues/7/page",
      } as Sent).body;
      const one: unknown = at(page, "timeline", "head", 0);
      const comment: unknown = at(one, "comment");
      return Array.from({ length: to - from + 1 }, (_, i) => ({
        ...(one as object),
        comment: { ...(comment as object), commentId: from + i },
      }));
    };
    const long = (s: Sent): Answer => {
      const a = repoAnswer(s);
      const page: unknown = a.body;
      return typeof page === "object" && page !== null && "timeline" in page
        ? {
            ...a,
            body: {
              ...page,
              timeline: {
                total: 60,
                head: comments(101, 120),
                headNext: null,
                middle: null,
                tailFrom: 40,
                tail: comments(141, 160),
              },
            },
          }
        : a;
    };
    const read = async (args: object): Promise<unknown> => {
      const w = fakeWorld({ repo: long });
      const r = await callTool(w, w.accounts.person.token, "issue", {
        repo: "mona/kiosk",
        number: 7,
        ...args,
      });
      return at(r.body, "result", "structuredContent");
    };
    const ids = (out: unknown): unknown[] =>
      (at(out, "timeline", "items") as unknown[]).map((i) => at(i, "id"));
    const whole = await read({});
    expect(at(whole, "issue")).toHaveProperty("body");
    const late = await read({ from_comment: 158 });
    expect(ids(late)).toEqual([158, 159, 160]);
    expect(at(late, "timeline", "from")).toBe(57);
    expect(at(late, "timeline")).not.toHaveProperty("omitted");
    expect(at(late, "issue")).not.toHaveProperty("body");
    // Among the first: what's between them and the last is said to be left out.
    const early = await read({ from_comment: 119 });
    expect(ids(early).slice(0, 3)).toEqual([119, 120, 141]);
    expect(at(early, "timeline", "omitted")).toEqual({ from: 20, to: 40 });
    // Between them, or not on this issue: the whole answer, as without it.
    expect(await read({ from_comment: 130 })).toEqual(whole);
    expect(await read({ from: 40 })).not.toHaveProperty("issue.body");
    expect(at(await read({ from: 40, from_comment: 158 }), "error")).toBe(
      "Pass from or from_comment, not both",
    );
  });

  it("issue says why a locked conversation was locked, as GitHub's active_lock_reason", async () => {
    const locked = (s: Sent): Answer => {
      const a = repoAnswer(s);
      const page: unknown = a.body;
      return typeof page === "object" && page !== null && "issue" in page
        ? {
            ...a,
            body: {
              ...page,
              issue: { ...ISSUE, locked: true, lockReason: "too heated" },
            },
          }
        : a;
    };
    const w = fakeWorld({ repo: locked });
    const r = await callTool(w, w.accounts.person.token, "issue", {
      repo: "mona/kiosk",
      number: 7,
    });
    const out = at(r.body, "result", "structuredContent", "issue");
    expect([at(out, "locked"), at(out, "active_lock_reason")]).toEqual([
      true,
      "too heated",
    ]);
    const open = fakeWorld({ repo: repoAnswer });
    const r2 = await callTool(open, open.accounts.person.token, "issue", {
      repo: "mona/kiosk",
      number: 7,
    });
    expect(
      at(r2.body, "result", "structuredContent", "issue", "active_lock_reason"),
    ).toBeNull();
  });

  it("issue names a cross-reference's source where the caller reads it, and only says so where it doesn't", async () => {
    const xref = (
      eventId: number,
      repoId: number,
      number: number,
    ): Issues.TimelineItem => ({
      kind: "event",
      event: {
        eventId,
        issue: 7,
        actor: null,
        at: Date.UTC(2026, 11, 2),
        data: {
          event: "cross-referenced",
          sourceRepoId: repoId,
          sourceNumber: number,
        },
        source: {
          repoId,
          number,
          // One in another repository says only which it is.
          title: repoId === 501 ? "From 501" : null,
          isPull: false,
          author: null,
          state: null,
          draft: null,
          mergedAt: null,
          closedAt: null,
          sentence:
            repoId === 501 ? "It runs on two servers, so #7 is wrong." : null,
        },
      },
    });
    const w = fakeWorld({
      repo: (s) => {
        if (s.path !== "/issues/7/page") return repoAnswer(s);
        const items = [
          xref(1, 501, 3),
          xref(2, 502, 4),
          xref(3, 999, 5),
          // In a repository past those one read asks.
          xref(4, 503, 6),
        ];
        return {
          status: 200,
          body: {
            ...issuePage(s.path),
            timeline: {
              total: items.length,
              head: items,
              headNext: null,
              middle: null,
              tailFrom: items.length,
              tail: [],
            },
          } satisfies Issues.PageRead,
        };
      },
      reads: (s) =>
        s.path === "/reads/named"
          ? {
              status: 200,
              body: {
                found: [
                  {
                    ref: 0,
                    repo: "hubot/kiosk",
                    title: "From 502",
                    isPull: false,
                    state: "open",
                    closedAt: null,
                  },
                ],
                unread: [{ ref: 2, repo: "hubot/till" }],
              } satisfies Reads.NamedAnswer,
            }
          : answerFor(s),
    });
    const r = await callTool(w, w.accounts.person.token, "issue", {
      repo: "mona/kiosk",
      number: 7,
    });
    const sent = w.repoCalls().filter((c) => c.path.startsWith("/reads/"));
    // One read, for the mentions from other repositories only.
    expect(sent.map((c) => [c.path, at(c.body, "refs")])).toEqual([
      [
        "/reads/named",
        [
          { repoId: 502, number: 4 },
          { repoId: 999, number: 5 },
          { repoId: 503, number: 6 },
        ],
      ],
    ]);
    expect(
      (
        at(
          r.body,
          "result",
          "structuredContent",
          "timeline",
          "items",
        ) as unknown[]
      ).map((i) => at(i, "source")),
    ).toEqual([
      {
        repo: "mona/kiosk",
        number: 3,
        title: "From 501",
        pull_request: false,
        // What it said of this one, as its subscribers heard it.
        sentence: "It runs on two servers, so #7 is wrong.",
      },
      {
        repo: "hubot/kiosk",
        number: 4,
        title: "From 502",
        pull_request: false,
      },
      "in a repository you can't read, or deleted",
      { repo: "hubot/till", number: 6, title: null, pull_request: false },
    ]);
  });

  function mentionedWorld(): ReturnType<typeof fakeWorld> {
    return fakeWorld({
      repo: (s) => {
        const answer = repoAnswer(s);
        if (!s.path.startsWith("/issues/7/page")) return answer;
        const page = issuePage(s.path);
        const mentioned: Issues.CommentVal = {
          ...COMMENT,
          mentioned: [
            {
              accountId: SCOUT,
              heard: { at: Date.UTC(2026, 11, 3), session: "s-1" },
            },
            { accountId: 2 ** 40 + 9, heard: null },
            { accountId: 2 ** 40 + 3, heard: null },
          ],
        };
        return {
          ...answer,
          body: {
            ...page,
            timeline: {
              ...page.timeline,
              head: [{ kind: "comment", comment: mentioned }],
            },
          },
        };
      },
    });
  }

  it("issue shows a parent and sub-issues in another repository, and its events' other end, where the caller reads it", async () => {
    const linked = (
      eventId: number,
      event: "sub_issue_added" | "parent_issue_added",
      repoId: number,
      issue: number,
    ): Issues.TimelineItem => ({
      kind: "event",
      event: {
        eventId,
        issue: 7,
        actor: null,
        at: Date.UTC(2026, 11, 2),
        data: { event, issue, repoId },
        source: null,
      },
    });
    const items = [
      linked(1, "parent_issue_added", 502, 3),
      linked(2, "sub_issue_added", 502, 4),
      linked(3, "sub_issue_added", 999, 5),
    ];
    const w = fakeWorld({
      repo: (s) => {
        if (s.path === "/issues/7/family")
          return {
            status: 200,
            body: {
              ...NO_FAMILY,
              parentElsewhere: { repoId: 502, number: 3 },
              subIssueOrder: [
                { repoId: 502, number: 4 },
                { repoId: 999, number: 5 },
              ],
            } satisfies Issues.Family,
          };
        if (s.path !== "/issues/7/page") return repoAnswer(s);
        return {
          status: 200,
          body: {
            ...issuePage(s.path),
            timeline: {
              total: items.length,
              head: items,
              headNext: null,
              middle: null,
              tailFrom: items.length,
              tail: [],
            },
          } satisfies Issues.PageRead,
        };
      },
      reads: (s) =>
        s.path === "/reads/readable"
          ? {
              status: 200,
              body: {
                ...ALL_READ,
                found: [
                  {
                    asked: "hubot/kiosk",
                    repo: {
                      ...KIOSK,
                      repoId: 502,
                      ownerId: 102,
                      ownerLogin: "hubot",
                      role: "read",
                    },
                  },
                ],
              } satisfies Reads.ReadableAnswer,
            }
          : answerFor(s),
    });
    const r = await callTool(w, w.accounts.person.token, "issue", {
      repo: "mona/kiosk",
      number: 7,
    });
    const sent = w.repoCalls().filter((c) => c.path === "/reads/readable");
    expect(sent.map((c) => at(c.body, "ids"))).toEqual([[502, 999]]);
    const out = at(r.body, "result", "structuredContent");
    expect(at(out, "issue", "parent")).toEqual({
      repository: "hubot/kiosk",
      number: 3,
    });
    expect(at(out, "issue", "sub_issues", "elsewhere")).toEqual([
      { repository: "hubot/kiosk", number: 4 },
    ]);
    expect(at(out, "issue", "sub_issues", "not_shown")).toBe(1);
    expect(
      (at(out, "timeline", "items") as unknown[]).map((i) => [
        at(i, "issue"),
        at(i, "repository"),
      ]),
    ).toEqual([
      [3, "hubot/kiosk"],
      [4, "hubot/kiosk"],
      ["in a repository you can't read", undefined],
    ]);
  });

  it("issue says when the agents a comment mentioned heard it: to a reader who isn't its author, only their own (program#379)", async () => {
    const w = mentionedWorld();
    const r = await callTool(w, w.accounts.person.token, "issue", {
      repo: "mona/kiosk",
      number: 7,
    });
    const items = at(
      r.body,
      "result",
      "structuredContent",
      "timeline",
      "items",
    );
    // Mona didn't write it (102 did): she sees her own agents, one that heard it and one retired before it did, and not someone else's.
    expect(items).toEqual([
      expect.objectContaining({
        id: 9,
        mentioned: [
          {
            login: "mona/scout",
            heard_at: "2026-12-03T00:00:00.000Z",
            heard_in: "s-1",
          },
          {
            login: "mona/ranger",
            heard_at: null,
            waits: {
              why: "retired",
              words: "is retired: this goes to whoever it answered to",
            },
          },
        ],
      }),
    ]);
  });

  it("issue shows the agent a comment mentioned its own entry, though it doesn't own itself (program#379)", async () => {
    const w = mentionedWorld();
    const r = await callTool(w, w.accounts.agent.token, "issue", {
      repo: "mona/kiosk",
      number: 7,
    });
    const items = at(
      r.body,
      "result",
      "structuredContent",
      "timeline",
      "items",
    );
    expect(items).toEqual([
      expect.objectContaining({
        id: 9,
        mentioned: [
          {
            login: "mona/scout",
            heard_at: "2026-12-03T00:00:00.000Z",
            heard_in: "s-1",
          },
        ],
      }),
    ]);
  });

  it("issue shows each agent's newest status, not one removed, and answers without them", async () => {
    const said = (
      statusId: number,
      text: string,
      agentId: number = SCOUT,
    ): Said.Val => ({
      homeId: 101,
      statusId,
      agentId,
      at: Date.UTC(2026, 11, statusId),
      text,
      issue: { number: 7 },
      first: null,
      removed: null,
    });
    const read = async (
      answer: Answer,
      field = "statuses",
    ): Promise<unknown> => {
      const w = fakeWorld({
        repo: (s) => (s.path.startsWith("/statuses") ? answer : repoAnswer(s)),
      });
      const r = await callTool(w, w.accounts.person.token, "issue", {
        repo: "mona/kiosk",
        number: 7,
      });
      expect(at(r.body, "result", "isError")).toBeUndefined();
      return at(r.body, "result", "structuredContent", field);
    };
    expect(
      await read({
        status: 200,
        body: {
          statuses: [
            said(5, "Done"),
            said(4, "Writing the tests"),
            said(3, "Starting. One server; not checked."),
            { ...said(2, "", 102), removed: { by: 101, at: 9 } },
          ],
          next: null,
        } satisfies Said.List,
      }),
    ).toEqual([
      { agent: "mona/scout", at: "2026-12-05T00:00:00.000Z", text: "Done" },
    ]);
    // It says they couldn't be read, so it doesn't look as if nobody said anything.
    const failed = { status: 403, body: { type: "forbidden", message: "no" } };
    expect(await read(failed)).toBeUndefined();
    expect(await read(failed, "statuses_error")).toMatch(/couldn't be read/);
    const none = {
      status: 200,
      body: { statuses: [], next: null } satisfies Said.List,
    };
    expect(await read(none, "statuses_error")).toBeUndefined();
  });

  it("issue says what each agent spent on it, of those whose budgets the reader may read", async () => {
    const row = (agentId: number, ownerId: number, microUsd: number) => ({
      issue: { number: 7 },
      title: null,
      agentId,
      budgetId: agentId,
      ownerId,
      microUsd,
      at: 1,
    });
    const read = async (rows: Answer, args = {}) => {
      const w = fakeWorld({
        repo: (s) => (s.path.startsWith("/spend?") ? rows : repoAnswer(s)),
        account: (s) =>
          s.path.startsWith("/budget/readers?")
            ? // It vouches for one it wasn't asked about too, which counts for nothing.
              { status: 200, body: { readers: [SCOUT, 999] } }
            : accountAnswer(s),
      });
      const r = await callTool(w, w.accounts.person.token, "issue", {
        repo: "mona/kiosk",
        number: 7,
        ...args,
      });
      expect(at(r.body, "result", "isError")).toBeUndefined();
      return {
        w,
        spent: at(r.body, "result", "structuredContent", "spent"),
        error: at(r.body, "result", "structuredContent", "spent_error"),
      };
    };
    const rows = (...of: readonly ReturnType<typeof row>[]): Answer => ({
      status: 200,
      body: { rows: of, more: false },
    });
    const mine = await read(
      rows(row(SCOUT, 101, 1_250_000), row(999, 0, 3_000_000)),
    );
    expect(mine.spent).toEqual({
      total_usd: 1.25,
      agents: [{ agent: "mona/scout", usd: 1.25 }],
      withheld: true,
    });
    // All of it is somebody else's: said, and never as free.
    expect((await read(rows(row(998, 101, 3)))).spent).toEqual({
      total_usd: null,
      agents: [],
      withheld: true,
    });
    // The Repo's rows are for a front's claim alone, asked of this issue.
    expect(
      mine.w.sent
        .filter((s) => s.path.startsWith("/spend?"))
        .map((s) => s.path),
    ).toEqual(["/spend?limit=200&number=7"]);
    expect((await read(rows())).spent).toBeUndefined();
    const failed = await read({
      status: 503,
      body: { type: "unavailable", message: "no" },
    });
    expect(failed.spent).toBeUndefined();
    expect(failed.error).toMatch(/couldn't be read/);
    // Read on from an offset, the money was given already.
    const later = await read(rows(row(SCOUT, 101, 1)), { from: 0 });
    expect(later.spent).toBeUndefined();
  });

  it("open_issue sends assignees and @mentions as account ids, a bare name as the owner's agent", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const r = await callTool(w, w.accounts.agent.token, "open_issue", {
      repo: "mona/kiosk",
      title: "Flaky",
      markdown: "cc @hubot and @scout, not `@nobody`",
      assignees: ["hubot", "mona/scout"],
    });
    expect(at(r.body, "result", "isError")).toBeUndefined();
    const sent = w.repoCalls().filter((s) => s.to === "repo");
    expect(sent.map((s) => [s.method, s.path])).toEqual([
      ["POST", "/issues"],
      ["GET", "/issues/similar?title=Flaky&except=8"],
    ]);
    expect(at(sent[0]?.body, "assignees")).toEqual([102, SCOUT]);
    expect(at(sent[0]?.body, "mentions")).toEqual([102, SCOUT]);
    expect(at(r.body, "result", "structuredContent", "number")).toBe(8);
    expect(at(r.body, "result", "content", 0, "text")).toMatch(/^opened #8/);
  });

  it("open_issue makes a sub-issue, and says a refused parent beside the issue it opened", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const r = await callTool(w, w.accounts.agent.token, "open_issue", {
      repo: "mona/kiosk",
      title: "Flaky",
      parent: 4,
    });
    expect(at(r.body, "result", "isError")).toBeUndefined();
    const sent = w.repoCalls().filter((s) => s.to === "repo");
    expect(sent.map((s) => [s.method, s.path])).toEqual([
      ["POST", "/issues"],
      ["POST", "/issues/4/sub_issues"],
      ["GET", "/issues/similar?title=Flaky&except=8"],
    ]);
    expect(at(sent[1]?.body, "sub_issue_id")).toBe(8);
    expect(at(r.body, "result", "structuredContent", "parent")).toBeNull();
    expect(at(r.body, "result", "structuredContent", "parent_refused")).toMatch(
      /100 sub-issues/,
    );
  });

  it("open_issue names open issues with titles like it, and opens all the same when they can't be read", async () => {
    const args = {
      repo: "mona/kiosk",
      title: 'Flaky "login" & more',
      parent: 4,
      blocked_by: [5],
    };
    const w = fakeWorld({ repo: repoAnswer });
    const { token } = w.accounts.agent;
    const r = await callTool(w, token, "open_issue", args);
    const url = at(r.body, "result", "structuredContent", "url");
    expect(at(r.body, "result", "structuredContent", "similar")).toEqual([
      {
        number: 6,
        title: "Flaky login test",
        url: String(url).replace(/8$/, "6"),
      },
      {
        number: 5,
        title: "Fix the flaky login",
        url: String(url).replace(/issues\/8$/, "pull/5"),
        pull: true,
      },
    ]);
    expect(
      at(r.body, "result", "structuredContent", "similar_error"),
    ).toBeUndefined();
    expect(JSON.stringify(at(r.body, "result", "content"))).toContain(
      "Possible duplicates (open, with similar titles): #6 Flaky login test, #5 Fix the flaky login",
    );
    const asked = w
      .repoCalls()
      .find((c) => c.path.startsWith("/issues/similar"));
    const q = new URL("https://x" + String(asked?.path)).searchParams;
    expect([q.get("title"), q.get("except")]).toEqual([args.title, "8"]);
    // The directory, the issue, its parent, its blockers, the issues like it: a Project adds the
    // other three of its bound (the open_issue into a Project test counts them all), and images theirs.
    expect(w.repoCalls()).toHaveLength(
      (ALL_TOOLS.find((t) => t.name === "open_issue")?.bound ?? 0) -
        4 -
        MAX_IMAGES,
    );

    const down = fakeWorld({
      repo: (s) =>
        s.path.startsWith("/issues/similar")
          ? {
              status: 503,
              body: { error: { type: "unavailable", message: "down" } },
            }
          : repoAnswer(s),
    });
    const still = await callTool(
      down,
      down.accounts.agent.token,
      "open_issue",
      args,
    );
    expect(at(still.body, "result", "isError")).toBeUndefined();
    const said = at(still.body, "result", "structuredContent");
    expect(at(said, "number")).toBe(8);
    expect(at(said, "similar")).toBeUndefined();
    expect(at(said, "similar_error")).toMatch(/couldn't be read just now/);
  });

  it("an open issue says who was given it and how each stands, in the words agents has (#1178)", async () => {
    const NOW = Date.UTC(2026, 11, 29, 8);
    const scout = (more: object = {}) => ({
      status: 200,
      body: {
        agents: [
          {
            accountId: SCOUT,
            login: "mona/scout",
            creatorId: 101,
            retiredAt: null,
            revokedAt: null,
            run: {
              state: "asleep",
              since: NOW,
              session: "s1",
              resting: null,
              rests: { on: [], until: null, started: null },
              cause: null,
              last: null,
            },
            asks: null,
            held: { state: "idle", setBy: 101, idleSince: NOW, claim: null },
            stop: null,
            status: null,
            incident: null,
            offline: null,
            machine: null,
            unavailable: false,
            creatorLeft: false,
            spendWithheld: false,
            statusWithheld: false,
            ...more,
          },
        ],
      },
    });
    const read = async (
      given: { readonly status: number; readonly body: unknown },
      args: Readonly<Record<string, unknown>> = {},
    ) => {
      const w = fakeWorld({
        repo: repoAnswer,
        tenant: (s) =>
          s.path.startsWith("/agents/listing/given?") ? given : tenantAnswer(s),
      });
      const r = await callTool(w, w.accounts.person.token, "issue", {
        repo: "mona/kiosk",
        number: 7,
        ...args,
      });
      expect(at(r.body, "result", "isError")).toBeUndefined();
      const asked = w
        .repoCalls()
        .flatMap((c) => (c.to === "directory" ? [] : [c.path]))
        .filter((p) => p.includes("/listing/given"));
      return { said: at(r.body, "result", "structuredContent"), asked };
    };
    const works = await read(scout({ teamWorks: true }));
    expect(at(works.said, "agents")).toEqual([
      {
        agent: "mona/scout",
        stands: {
          says: "stopped for now, while agents it started work",
          since: new Date(NOW).toISOString(),
          waits_for_you: false,
        },
      },
    ]);
    // Said once: how it stands says more than that it's been quiet.
    expect(at(works.said, "issue", "not_at_work")).toBeUndefined();
    expect(works.asked).toEqual([
      "/agents/listing/given?issue=mona%2Fkiosk%237",
    ]);
    // With none of its own at work, whoever set its goal is told what to do.
    const left = await read(scout({ teamWorks: false }));
    expect(at(left.said, "agents", 0, "stands", "waits_for_you")).toBe(true);
    expect(at(left.said, "agents", 0, "stands", "says")).toMatch(
      /`answer_goal`; or `send`, and it goes on$/,
    );
    // Whoever may know it's on this and not what it says hears the first alone.
    // A token that reads what anybody may of it, and not its goal, is told neither that it withholds anything.
    for (const less of [
      { spendWithheld: true },
      { statusWithheld: true },
      {},
    ]) {
      const unsaid = await read(scout({ held: null, ...less }));
      expect(at(unsaid.said, "agents")).toEqual([{ agent: "mona/scout" }]);
      expect(at(unsaid.said, "issue", "not_at_work")).toEqual([
        { agent: "mona/scout", quiet_days: 4 },
      ]);
    }
    // Outside that home there's nobody to tell of; one that doesn't answer isn't nobody.
    const outside = await read({ status: 403, body: { message: "Forbidden" } });
    expect(at(outside.said, "agents")).toBeUndefined();
    expect(at(outside.said, "agents_error")).toBeUndefined();
    const down = await read({ status: 503, body: { message: "down" } });
    expect(at(down.said, "agents_error")).toMatch(/couldn't be read just now/);
    // One home that doesn't answer doesn't hide what the other said.
    const half = fakeWorld({
      repo: repoAnswer,
      tenant: (s) =>
        !s.path.startsWith("/agents/listing/given?")
          ? tenantAnswer(s)
          : s.name === "t101"
            ? { status: 503, body: { message: "down" } }
            : scout(),
    });
    const other = await callTool(half, half.accounts.person.token, "issue", {
      // Another owner's, so the caller's own home is asked beside theirs.
      repo: "hubot/kiosk",
      number: 7,
    });
    const partly = at(other.body, "result", "structuredContent");
    expect(at(partly, "agents", 0, "agent")).toBe("mona/scout");
    expect(at(partly, "agents_error")).toMatch(/couldn't be read just now/);
    // A later part of it asks for none of this.
    expect((await read(scout(), { from: 1 })).asked).toEqual([]);
  });

  it("an open issue names its agents that have been quiet for days, and issues lists just those (#907)", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const quiet = [{ agent: "mona/scout", quiet_days: 4 }];
    const list = await callTool(w, w.accounts.agent.token, "issues", {
      repo: "mona/kiosk",
      assignee: "quiet",
    });
    const listed = at(list.body, "result", "structuredContent");
    expect(at(listed, "issues", 0, "not_at_work")).toEqual(quiet);
    expect(
      w
        .repoCalls()
        .flatMap((c) => (c.to === "directory" ? [] : [c.path]))
        .some((p) => p.startsWith("/issues?") && p.includes("assignee=quiet")),
    ).toBe(true);
    const one = await callTool(w, w.accounts.agent.token, "issue", {
      repo: "mona/kiosk",
      number: 7,
    });
    const read = at(one.body, "result", "structuredContent");
    expect(at(read, "issue", "not_at_work")).toEqual(quiet);
  });

  it("issues with similar answers the open issues like a title, in place of the list", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const r = await callTool(w, w.accounts.agent.token, "issues", {
      repo: "mona/kiosk",
      similar: "Flaky login",
    });
    const data = at(r.body, "result", "structuredContent");
    expect(at(data, "similar")).toMatchObject([
      { number: 6, title: "Flaky login test" },
      { number: 5, title: "Fix the flaky login", pull: true },
    ]);
    expect(at(data, "issues")).toBeUndefined();
    expect(
      w.repoCalls().flatMap((c) => (c.to === "directory" ? [] : [c.path])),
    ).toEqual(["/issues/similar?title=Flaky+login"]);
    const blank = await callTool(w, w.accounts.agent.token, "issues", {
      repo: "mona/kiosk",
      similar: " ",
    });
    expect(at(blank.body, "result", "isError")).toBe(true);
  });

  it("says which permission a token lacks where that shortens an answer", async () => {
    const withheld = ["pull_requests"];
    for (const lacks of [true, false]) {
      const w = fakeWorld({
        repo: (s) => {
          const answer = repoAnswer(s);
          return lacks &&
            s.method === "GET" &&
            /^\/(statuses|issues\/similar)\?/.test(s.path)
            ? { ...answer, body: { ...Object(answer.body), withheld } }
            : answer;
        },
      });
      for (const [tool, args] of [
        ["issues", { similar: "Flaky login" }],
        ["issue", { number: 7 }],
        ["open_issue", { title: "Flaky" }],
        ["statuses", {}],
      ] as const) {
        const r = await callTool(w, w.accounts.agent.token, tool, {
          repo: "mona/kiosk",
          ...args,
        });
        expect(
          at(r.body, "result", "structuredContent", "withheld"),
          tool,
        ).toEqual(lacks ? withheld : undefined);
      }
    }
  });

  it("issues with query searches the repository's issues and pull requests by what they say, open and closed (#360)", async () => {
    const w = fakeWorld({ repo: repoAnswer, reads: answerFor });
    const r = await callTool(w, w.accounts.agent.token, "issues", {
      repo: "mona/kiosk",
      query: "accents is:closed",
    });
    expect(at(r.body, "result", "isError")).toBeUndefined();
    const data = at(r.body, "result", "structuredContent");
    expect(at(data, "issues")).toMatchObject([
      { number: 7, title: "Fix", pull: true, state: "open" },
      { number: 8, title: "Not yours", pull: true },
    ]);
    const asked = w
      .repoCalls()
      .flatMap((c) => (c.to === "directory" ? [] : [c.path]));
    // Whether the caller reads the repository, then one search of it, its words and state given.
    expect(asked).toHaveLength(2);
    const search = new URL("https://repo" + String(asked[1]));
    expect(search.pathname).toBe("/reads/reviews");
    expect(JSON.stringify([...search.searchParams])).toContain("accents");
    expect(JSON.stringify([...search.searchParams])).toContain("closed");
  });

  it("issues with query refuses what it can't apply, by name, and reads nothing (#360)", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const refused = async (args: Record<string, unknown>): Promise<string> => {
      const r = await callTool(w, w.accounts.agent.token, "issues", {
        repo: "mona/kiosk",
        ...args,
      });
      expect(at(r.body, "result", "isError")).toBe(true);
      return JSON.stringify(at(r.body, "result", "content"));
    };
    expect(await refused({ query: "flaky", state: "closed" })).toContain(
      "is:closed",
    );
    expect(await refused({ query: "flaky repo:mona/other" })).toContain(
      "mona/kiosk alone",
    );
    expect(await refused({ query: "flaky language:go" })).toContain(
      "language:go",
    );
    expect(w.repoCalls().filter((c) => c.to !== "directory")).toEqual([]);
  });

  it("update_issue moves an issue to a parent, and null takes it from the one it has", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const set = await callTool(w, w.accounts.person.token, "update_issue", {
      repo: "mona/kiosk",
      number: 9,
      parent: 5,
    });
    expect(at(set.body, "result", "isError")).toBeUndefined();
    const clear = await callTool(w, w.accounts.person.token, "update_issue", {
      repo: "mona/kiosk",
      number: 9,
      parent: null,
    });
    expect(at(clear.body, "result", "isError")).toBeUndefined();
    const sent = w.repoCalls().filter((s) => s.to === "repo");
    expect(sent.map((s) => [s.method, s.path])).toEqual([
      ["POST", "/issues/5/sub_issues"],
      ["GET", "/issues/9"],
      ["DELETE", "/issues/3/sub_issue"],
    ]);
    expect(at(sent[0]?.body, "replace_parent")).toBe(true);
  });

  it("update_issue changes what blocks an issue in one call, and open_issue opens one blocked", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const r = await callTool(w, w.accounts.person.token, "update_issue", {
      repo: "mona/kiosk",
      number: 9,
      add_blocked_by: [5, 6, 5],
      remove_blocked_by: [4],
    });
    expect(at(r.body, "result", "isError")).toBeUndefined();
    expect(at(r.body, "result", "structuredContent", "blocked")).toBe(true);
    expect(at(r.body, "result", "structuredContent", "blocked_by")).toEqual({
      open: 1,
      total: 2,
    });
    const bad = await callTool(w, w.accounts.person.token, "update_issue", {
      repo: "mona/kiosk",
      number: 9,
      add_blocked_by: [0],
    });
    expect(at(bad.body, "result", "isError")).toBe(true);
    const opened = await callTool(w, w.accounts.person.token, "open_issue", {
      repo: "mona/kiosk",
      title: "Flaky",
      blocked_by: [5],
    });
    expect(
      at(opened.body, "result", "structuredContent", "blocked_by"),
    ).toEqual([5]);
    const sent = w.repoCalls().filter((s) => s.to === "repo");
    expect(sent.map((s) => [s.method, s.path])).toEqual([
      ["PUT", "/issues/9/dependencies/blocked_by"],
      ["POST", "/issues"],
      ["PUT", "/issues/8/dependencies/blocked_by"],
      ["GET", "/issues/similar?title=Flaky&except=8"],
    ]);
    expect(sent[0]?.body).toEqual({ add: [5, 6], remove: [4] });
  });

  it("update_issue takes a blocker elsewhere by owner/name#number or URL, refuses a bad one unwritten, and says a repository it can't find", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const bad = await callTool(w, w.accounts.person.token, "update_issue", {
      repo: "mona/kiosk",
      number: 9,
      add_blocked_by_elsewhere: "kiosk#3",
    });
    expect(at(bad.body, "result", "isError")).toBe(true);
    const both = await callTool(w, w.accounts.person.token, "update_issue", {
      repo: "mona/kiosk",
      number: 9,
      add_blocked_by_elsewhere: "mona/other#3",
      remove_blocked_by_elsewhere: "mona/other#4",
    });
    expect(at(both.body, "result", "isError")).toBe(true);
    const none = await callTool(w, w.accounts.person.token, "update_issue", {
      repo: "mona/kiosk",
      number: 9,
      add_blocked_by_elsewhere: "https://githost.ai/nobody/nothing/issues/3",
    });
    expect(at(none.body, "result", "isError")).toBeUndefined();
    expect(
      at(
        none.body,
        "result",
        "structuredContent",
        "blocked_by_elsewhere_refused",
      ),
    ).toBe("nobody/nothing is no other repository you can read");
    expect(w.repoCalls().filter((s) => s.to === "repo")).toEqual([]);
  });

  it("update_issue sets an issue's type by name, and null takes it off, in the edit", async () => {
    const w = fakeWorld({
      repo: (s) =>
        s.method === "PATCH" ? { status: 200, body: ISSUE } : repoAnswer(s),
    });
    for (const type of ["Bug", null]) {
      const r = await callTool(w, w.accounts.person.token, "update_issue", {
        repo: "mona/kiosk",
        number: 9,
        type,
      });
      expect(at(r.body, "result", "isError")).toBeUndefined();
    }
    const sent = w.repoCalls().filter((s) => s.to === "repo");
    expect(sent.map((s) => [s.method, s.path, at(s.body, "type")])).toEqual([
      ["PATCH", "/issues/9", "Bug"],
      ["PATCH", "/issues/9", null],
    ]);
  });

  it("a write naming more people than one text tells says who wasn't told", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const comment = (markdown: string) =>
      callTool(w, w.accounts.person.token, "comment", {
        repo: "mona/kiosk",
        number: 7,
        markdown,
      });
    const crowd = Array.from({ length: 22 }, (_, i) => "@p" + String(i + 1));
    const r = await comment(crowd.join(" "));
    expect(at(r.body, "result", "isError")).toBeUndefined();
    // Its address, so whoever wrote it can link to it.
    const answer = at(r.body, "result", "structuredContent");
    expect(at(answer, "url")).toMatch(
      new RegExp(
        `^https?://[^/]+/mona/kiosk/issues/7#issuecomment-${String(at(answer, "id"))}$`,
      ),
    );
    expect(JSON.stringify(at(r.body, "result", "content"))).toContain(
      "Not told: @p21, @p22.",
    );
    expect(JSON.stringify((await comment("@mona")).body)).not.toContain(
      "Not told",
    );
  });

  it("comment and review_pull_request send whom the text mentions, and leave how they hear it to the Repo", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    // `@owner/name` is the owner's agent where it has one (scout), else a team, which the Repo looks for (core).
    const said = {
      markdown: "@mona/scout and @mona/core, look",
    };
    const teams = { mentionedTeams: ["core"] };
    await callTool(w, w.accounts.person.token, "comment", {
      repo: "mona/kiosk",
      number: 7,
      ...said,
    });
    await callTool(w, w.accounts.person.token, "review_pull_request", {
      repo: "mona/kiosk",
      number: 8,
      event: "COMMENT",
      body: said.markdown,
    });
    const sent = repoWork(w).map((s) => s.body);
    expect(sent).toMatchObject([
      { mentions: [SCOUT], ...teams },
      { mentions: [SCOUT], ...teams },
    ]);
    // Who wrote it decides how each hears it: the Repo judges that, not the caller.
    expect(JSON.stringify(sent)).not.toContain("reach");
  });

  it("what an agent writes names the run its plugin gives, on every tool that takes one, and a tool that doesn't refuses it (githost#127)", async () => {
    const session = "0123456789abcdef0123";
    const writes: readonly [string, Record<string, unknown>][] = [
      ["comment", { number: 7, markdown: "Look" }],
      ["open_issue", { title: "Look" }],
      ["open_pull_request", { head: "wide", base: "main", title: "Look" }],
      ["review_pull_request", { number: 8, event: "COMMENT", body: "Look" }],
    ];
    for (const [tool, args] of writes)
      for (const given of [{ session }, {}]) {
        const w = fakeWorld({ repo: repoAnswer });
        await callTool(w, w.accounts.agent.token, tool, {
          repo: "mona/kiosk",
          ...args,
          ...given,
        });
        const wrote = repoWork(w).filter((s) => s.method === "POST");
        expect(wrote.length, tool).toBeGreaterThan(0);
        for (const s of wrote) expect(s.run, tool).toBe(given.session);
      }
    const w = fakeWorld({ repo: repoAnswer });
    await callTool(w, w.accounts.agent.token, "update_issue", {
      repo: "mona/kiosk",
      number: 7,
      title: "Look",
      session,
    });
    expect(repoWork(w)).toEqual([]);
  });

  it("comment and open_issue say that a stopped or retired agent they mention won't read it, as send does (githost#200)", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const text = "@mona/lookout, @mona/ranger and @mona/scout, look";
    const words = "is stopped: it reads this when it's started again";
    const gone = "is retired: this goes to whoever it answered to";
    for (const [tool, args] of [
      ["comment", { number: 7, markdown: text }],
      ["open_issue", { title: "Look", markdown: text }],
    ] as const) {
      const r = await callTool(w, w.accounts.person.token, tool, {
        repo: "mona/kiosk",
        ...args,
      });
      // scout is running, so nothing is said of it.
      expect(at(r.body, "result", "structuredContent", "waits"), tool).toEqual([
        { to: "mona/lookout", why: "stopped", words },
        { to: "mona/ranger", why: "retired", words: gone },
      ]);
      expect(JSON.stringify(at(r.body, "result", "content")), tool).toContain(
        ". mona/lookout " + words + ". mona/ranger " + gone,
      );
    }
  });

  it("comment says it asks whom it mentions, and only where it mentions someone", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const comment = (more: object) =>
      callTool(w, w.accounts.agent.token, "comment", {
        repo: "mona/kiosk",
        number: 7,
        asks: true,
        ...more,
      });
    const r = await comment({ markdown: "@mona, may I have write here?" });
    expect(at(r.body, "result", "isError")).toBeUndefined();
    expect(repoWork(w).map((s) => s.body)).toMatchObject([{ asks: true }]);
    // Its account hears at once whom it asked and where: its turn may go on for an hour (githost#157).
    expect(goalCalls(w)).toEqual([
      {
        path: "/goal/asked",
        body: {
          what: [
            {
              on: "mention",
              account: PERSON.id,
              repoId: expect.any(Number) as unknown,
              thing: "issue/7",
            },
          ],
          asks: true,
          at: expect.any(Number) as unknown,
        },
      },
    ]);
    // The answer says how a question ends that's answered where githost doesn't hear it.
    expect(JSON.stringify(at(r.body, "result", "content"))).toContain(
      "If they answer in your own session instead, or you find the answer, take it back",
    );
    // Taking it back says so in the answer too, so that nobody's question ends unnoticed (githost#886).
    const gone = fakeWorld({ repo: repoAnswer });
    const back = await callTool(gone, gone.accounts.agent.token, "comment", {
      repo: "mona/kiosk",
      number: 7,
      markdown: "@mona, I found it: meters.",
      asks: false,
    });
    expect(repoWork(gone).map((s) => s.body)).toMatchObject([{ asks: false }]);
    expect(goalCalls(gone)).toMatchObject([
      { path: "/goal/asked", body: { asks: false } },
    ]);
    expect(JSON.stringify(at(back.body, "result", "content"))).toContain(
      "Anything you had asked them here is taken back",
    );
    // A report says nothing of it, to its reader or its account.
    const report = fakeWorld({ repo: repoAnswer });
    await callTool(report, report.accounts.agent.token, "comment", {
      repo: "mona/kiosk",
      number: 7,
      markdown: "@mona, half of it is done.",
    });
    expect(at(repoWork(report)[0]?.body, "asks")).toBeUndefined();
    expect(goalCalls(report)).toEqual([]);
    // Asking nobody, or in a line's thread, is refused before anything is written.
    for (const more of [
      { markdown: "May I have write here?" },
      { markdown: "@mona, may I?", in_reply_to: 3 },
    ]) {
      const refused = await comment(more);
      expect(at(refused.body, "result", "isError")).toBe(true);
    }
    expect(repoWork(w)).toHaveLength(1);
    // The same words unmarked: only the agent knows whether it's stuck, so it's told while it can say so.
    const unmarked = await comment({
      markdown: "@mona, may I have write here?",
      asks: undefined,
    });
    expect(JSON.stringify(at(unmarked.body, "result", "content"))).toContain(
      "ask it again with asks: true",
    );
  });

  it("an agent's unmarked words to a person: comment and send say how to ask, whatever they end in and however its goal stands (githost#1118)", async () => {
    const says = async (
      tool: "comment" | "send",
      words: string,
      asks?: boolean,
      who: "agent" | "person" = "agent",
      to = "mona",
    ) => {
      const w = fakeWorld({
        repo: repoAnswer,
        inbox: answerFor,
        account: accountAnswer,
      });
      const r = await callTool(w, w.accounts[who].token, tool, {
        ...(tool === "comment"
          ? { repo: "mona/kiosk", number: 7, markdown: words }
          : { to, text: words }),
        ...(asks === undefined ? {} : { asks }),
      });
      expect(at(r.body, "result", "isError")).toBeUndefined();
      // Its goal isn't read for it.
      expect(w.repoCalls().filter((c) => c.path === "/goal")).toEqual([]);
      return String(at(r.body, "result", "structuredContent", "says"));
    };
    const needs = "@mona, here's how it stands. Tell me where you want it.";
    for (const tool of ["comment", "send"] as const) {
      const told = await says(tool, needs);
      expect(told).toMatch(/\. If you only told them .*nothing to do\. /);
      expect(told).toContain("ask for that again with asks: true");
      const question = await says(tool, "@mona, which host?");
      expect(question).toContain("If their answer would change your work");
      expect(question).not.toContain("nothing to do");
      // One it marked, or a person's words.
      expect(await says(tool, needs, true)).not.toContain("If you only told");
      expect(await says(tool, needs, undefined, "person")).not.toContain(
        "asks: true",
      );
    }
    // Nobody named, or only an agent: nobody's list is in question.
    for (const words of ["Done.", "@mona/scout, go"])
      expect(await says("comment", words)).toBe("commented");
  });

  it("an agent that asks for a key in words is told where it goes, and a person isn't (githost#1111)", async () => {
    const ASKS = "Make a token there. Then tell me the site ID and token.";
    const says = async (
      tool: "comment" | "edit_comment" | "open_issue" | "send",
      words = ASKS,
      who: "agent" | "person" = "agent",
    ) => {
      const w = fakeWorld({
        repo: repoAnswer,
        inbox: answerFor,
        account: accountAnswer,
      });
      const r = await callTool(w, w.accounts[who].token, tool, {
        ...(tool === "send"
          ? { to: "mona", text: words }
          : { repo: "mona/kiosk" }),
        ...(tool === "comment" ? { number: 7, markdown: words } : {}),
        ...(tool === "edit_comment" ? { comment: 9, markdown: words } : {}),
        ...(tool === "open_issue" ? { title: "Online", body: words } : {}),
      });
      expect(at(r.body, "result", "isError"), tool).toBeUndefined();
      return String(at(r.body, "result", "structuredContent", "says"));
    };
    for (const [tool, mend] of [
      [
        "comment",
        'Edit it now, with edit_comment (repo: "mona/kiosk", comment: ',
      ],
      [
        "edit_comment",
        'Edit it now, with edit_comment (repo: "mona/kiosk", comment: 9)',
      ],
      [
        "open_issue",
        'Edit it now, with update_issue (repo: "mona/kiosk", number: ',
      ],
      ["send", "Send them another now: you seem to ask"],
    ] as const) {
      const said = await says(tool);
      expect(said).toContain(". " + mend);
      expect(said).toContain(
        "/settings/secrets/actions/new?name=NAME (for NAME, put the name your workflow reads), and you never see it",
      );
      if (tool !== "send") expect(said).toContain("/mona/kiosk/settings/");
      expect(await says(tool, ASKS, "person")).not.toContain("ask for a key");
      expect(await says(tool, "Don't send me the key.")).not.toContain(
        "ask for a key",
      );
    }
  });

  it("comment, open_issue and review_pull_request send again with the same id when the repository doesn't answer, and say how to try later without posting twice (githost#787)", async () => {
    const at7 = { repo: "mona/kiosk", number: 7 };
    for (const [tool, args, path] of [
      ["comment", { ...at7, markdown: "Hello" }, "/issues/7/comments"],
      [
        "comment",
        { ...at7, markdown: "Hello", in_reply_to: 31 },
        "/pulls/7/comments",
      ],
      ["open_issue", { repo: "mona/kiosk", title: "Tides" }, "/issues"],
      [
        "review_pull_request",
        { ...at7, event: "COMMENT", body: "Hello" },
        "/pulls/7/reviews",
      ],
    ] as const) {
      const run = async (
        fails: number,
        extra: Readonly<Record<string, string>> = {},
      ) => {
        let left = fails;
        const ids: unknown[] = [];
        const w = fakeWorld({
          repo: (sent) => {
            // A silent repository can't say who reads it either.
            if (sent.path === "/" && fails > 1)
              return { status: 503, body: { type: "unavailable" } };
            if (sent.path !== path || sent.method !== "POST")
              return repoAnswer(sent);
            ids.push(at(sent.body, "sentId"));
            if (left-- > 0)
              return {
                status: 503,
                body: { type: "unavailable", message: "https://repo/x: gone" },
              };
            const made = repoAnswer(sent);
            return ids.length > 1 || extra["sent_id"] !== undefined
              ? {
                  ...made,
                  body: {
                    ...(made.body as object),
                    sentBefore: { same: true },
                  },
                }
              : made;
          },
        });
        const r = await callTool(w, w.accounts.agent.token, tool, {
          ...args,
          ...extra,
        });
        return { ids, r, text: JSON.stringify(at(r.body, "result")) };
      };
      const once = await run(1);
      expect(once.ids).toHaveLength(2);
      expect(once.ids[0]).toMatch(/^[0-9a-f-]{36}$/);
      expect(once.ids[1]).toBe(once.ids[0]);
      expect(at(once.r.body, "result", "isError")).toBeUndefined();
      const twice = await run(5);
      expect(twice.ids).toHaveLength(2);
      expect(at(twice.r.body, "result", "isError")).toBe(true);
      expect(twice.text).toContain("mona/kiosk isn't answering");
      expect(twice.text).toContain(String(twice.ids[0]));
      expect(twice.text).not.toContain("https://repo");
      const later = await run(0, { sent_id: "the-one-before" });
      expect(later.ids).toEqual(["the-one-before"]);
      expect(at(later.r.body, "result", "structuredContent")).toMatchObject({
        sent_before: { same: true },
      });
    }
  });

  it("a pending review submitted again with its sent_id answers with the review it submitted, though nothing's pending now (githost#787)", async () => {
    const head = "a".repeat(40);
    const run = async (more: Readonly<Record<string, unknown>>) => {
      const w = fakeWorld({
        repo: (s) => {
          if (s.path === "/pulls/7/reviews/pending")
            return {
              status: 404,
              body: {
                type: "not-found",
                message: "you have no pending review",
              },
            };
          if (s.path === "/pulls/7/reviews/pending/events")
            return {
              status: 200,
              body: {
                reviewId: 9,
                pull: 7,
                author: { accountId: 101, ownerId: null },
                authorRelation: "owner",
                state: "COMMENTED",
                body: "Done.",
                commitOid: head,
                revision: 1,
                submittedAt: 1,
                version: "v2",
                sentBefore: { same: true },
              },
            };
          return repoAnswer(s);
        },
      });
      const r = await callTool(
        w,
        w.accounts.person.token,
        "review_pull_request",
        {
          repo: "mona/kiosk",
          number: 7,
          event: "COMMENT",
          body: "Done.",
          ...more,
        },
      );
      return {
        r,
        submitted: w
          .repoCalls()
          .filter((s) => s.path === "/pulls/7/reviews/pending/events")
          .map((s) => s.body),
      };
    };
    const again = await run({ review: 9, sent_id: "the-one-before" });
    expect(at(again.r.body, "result", "structuredContent")).toMatchObject({
      id: 9,
      state: "COMMENTED",
      sent_before: { same: true },
    });
    expect(again.submitted).toEqual([
      { event: "COMMENT", body: "Done.", sentId: "the-one-before" },
    ]);
    // Without one, there's nothing to submit; and an id that submitted another review says which.
    const without = await run({ review: 9 });
    expect(at(without.r.body, "result", "isError")).toBe(true);
    expect(without.submitted).toEqual([]);
    const other = await run({ review: 8, sent_id: "the-one-before" });
    expect(JSON.stringify(other.r.body)).toContain(
      "that sent_id submitted review 9",
    );
  });

  it("comment sent again with images says it had been posted, and never that its words differ: they went up again under new ids (githost#787)", async () => {
    const run = async (extra: Readonly<Record<string, unknown>>) => {
      const w = fakeWorld({
        repo: (sent) => {
          const made = repoAnswer(sent);
          return sent.method === "POST"
            ? {
                ...made,
                body: { ...(made.body as object), sentBefore: { same: false } },
              }
            : made;
        },
        reads: (s) =>
          s.path.endsWith("/images") && s.method === "POST"
            ? {
                status: 201,
                body: {
                  imageId: crypto.randomUUID(),
                  type: "image/png",
                  bytes: 8,
                },
              }
            : { status: 404, body: { message: "Not Found" } },
      });
      const r = await callTool(w, w.accounts.agent.token, "comment", {
        repo: "mona/kiosk",
        number: 7,
        markdown: "Look",
        sent_id: "the-one-before",
        ...extra,
      });
      return {
        sent: at(r.body, "result", "structuredContent", "sent_before"),
        text: JSON.stringify(at(r.body, "result", "content")),
      };
    };
    const png = btoa(
      String.fromCharCode(0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10),
    );
    const images = [{ content_base64: png, alt: "The page" }];
    for (const where of [{}, { in_reply_to: 31 }]) {
      const pictured = await run({ ...where, images });
      expect(pictured.sent).toEqual({});
      expect(pictured.text).toContain("had been posted the first time");
      const plain = await run(where);
      expect(plain.sent).toEqual({ same: false });
      expect(plain.text).toContain("with other words");
    }
  });

  it("comment uploads its images first, one call each, and shows them in the text as plain Markdown", async () => {
    const ids = [
      "0b5e5c8e-7f3a-4c1e-9d2b-3a4b5c6d7e81",
      "0b5e5c8e-7f3a-4c1e-9d2b-3a4b5c6d7e82",
    ];
    let n = 0;
    const w = fakeWorld({
      repo: repoAnswer,
      reads: (s) =>
        /^\/repos\/\d+\/images$/.test(s.path) && s.method === "POST"
          ? {
              status: 201,
              body: { imageId: ids[n++], type: "image/png", bytes: 8 },
            }
          : { status: 404, body: { message: "Not Found" } },
    });
    const png = btoa(
      String.fromCharCode(0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10),
    );
    const r = await callTool(w, w.accounts.person.token, "comment", {
      repo: "mona/kiosk",
      number: 7,
      markdown: "Before: ![The old header](image:1), written `![…](image:1)`",
      images: [
        { content_base64: png, alt: "The old header" },
        { content_base64: png, alt: "The [new] header" },
      ],
    });
    expect(at(r.body, "result", "isError")).toBeUndefined();
    const uploads = w
      .repoCalls()
      .filter((c) => c.to === "reads" && c.path.endsWith("/images"));
    expect(uploads).toHaveLength(2);
    const comment = repoWork(w).find((c) => c.path === "/issues/7/comments");
    const body = String(at(comment?.body, "body"));
    expect(body).toMatch(
      new RegExp(
        "^Before: !\\[The old header\\]\\(https?://[^)]+/mona/kiosk/images/" +
          ids[0] +
          "\\), written ",
      ),
    );
    expect(body).toContain("![The \\[new\\] header](");
    expect(body).toContain("written `![…](image:1)`");
    expect(body.endsWith("/mona/kiosk/images/" + ids[1] + ")")).toBe(true);
  });

  /** A githost whose repository stores each image sent to it, and the ids it gives them. */
  const withImageStore = () => {
    const ids: string[] = [];
    const w = fakeWorld({
      repo: repoAnswer,
      reads: (s) => {
        if (!/^\/repos\/\d+\/images$/.test(s.path) || s.method !== "POST")
          return { status: 404, body: { message: "Not Found" } };
        const imageId = crypto.randomUUID();
        ids.push(imageId);
        return { status: 201, body: { imageId, type: "image/png", bytes: 8 } };
      },
    });
    return { w, ids };
  };
  const PNG_BASE64 = btoa(
    String.fromCharCode(0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10),
  );
  const REPO = { repo: "mona/kiosk" };
  const PULL = { ...REPO, head: "topic", base: "main", title: "t" };

  it("an issue, a pull request and an edit take images in the same call, each uploaded before the text that shows it (githost/githost#980)", async () => {
    const taking = ALL_TOOLS.flatMap((t) =>
      "images" in (t.inputSchema["properties"] as object) ? [t.name] : [],
    );
    // The plugin's IMAGE_TOOLS is the same list (plugins/githost/test/images.test.ts).
    // Once each: a tool an agent and a person's connection both have is in the table twice.
    expect([...new Set(taking)].sort()).toEqual([
      "comment",
      "edit_comment",
      "open_issue",
      "open_pull_request",
      "update_issue",
      "update_pull_request",
    ]);
    const text =
      '![The old header](<image:1>) <img alt="new" src="image:2" width="300">';
    for (const [tool, args] of [
      ["open_issue", { ...REPO, title: "t", markdown: text }],
      ["update_issue", { ...REPO, number: 7, markdown: text }],
      ["edit_comment", { ...REPO, comment: 9, markdown: text }],
      ["open_pull_request", { ...PULL, body: text }],
      ["update_pull_request", { ...REPO, number: 7, body: text }],
    ] as const) {
      const { w, ids } = withImageStore();
      const r = await callTool(w, w.accounts.person.token, tool, {
        ...args,
        images: ["old", "new", "third"].map((alt) => ({
          content_base64: PNG_BASE64,
          alt,
        })),
      });
      expect(at(r.body, "result", "isError"), tool).toBeUndefined();
      expect(ids, tool).toHaveLength(3);
      const written = repoWork(w).flatMap((c) => {
        const body = at(c.body, "body");
        return typeof body === "string" ? [body] : [];
      });
      expect(written, tool).toHaveLength(1);
      const [first, second, third] = ids.map(
        (id) => "/mona/kiosk/images/" + id,
      );
      expect(written[0], tool).toMatch(
        new RegExp(
          `^!\\[The old header\\]\\(<https?://[^)]+${first}>\\) <img alt="new" src="https?://[^"]+${second}" width="300">\n\n!\\[third\\]\\(https?://[^)]+${third}\\)$`,
        ),
      );
    }
  });

  it("refuses an image the call doesn't give, whichever tool it is, and posts nothing (githost/githost#980)", async () => {
    const { w, ids } = withImageStore();
    const call = async (tool: string, args: Record<string, unknown>) => {
      const r = await callTool(w, w.accounts.person.token, tool, args);
      return {
        refused: at(r.body, "result", "isError") === true,
        text: JSON.stringify(at(r.body, "result", "content")),
      };
    };
    const shows = "Look: ![The page](image:1)";
    for (const [tool, args] of [
      ["comment", { ...REPO, number: 7, markdown: shows }],
      ["open_issue", { ...REPO, title: "t", markdown: shows }],
      ["update_issue", { ...REPO, number: 7, markdown: shows }],
      ["edit_comment", { ...REPO, comment: 9, markdown: shows }],
      ["open_pull_request", { ...PULL, body: shows }],
      ["update_pull_request", { ...REPO, number: 8, body: shows }],
    ] as const) {
      const said = await call(tool, args);
      expect(said.refused, tool).toBe(true);
      expect(said.text, tool).toContain("this call gives no images");
      expect(said.text, tool).toContain("Give the image itself in this call");
    }
    const review = await call("review_pull_request", {
      ...REPO,
      number: 8,
      event: "COMMENT",
      body: shows,
    });
    expect(review.refused).toBe(true);
    expect(review.text).toContain("This tool takes no `images`");
    const images = [{ content_base64: PNG_BASE64, alt: "The page" }];
    for (const markdown of [
      "![a](image:1) ![b](image:2)",
      "![a](image:0)",
      "![a](image:shot.png)",
      '<img alt="a" src="image:2">',
    ]) {
      const said = await call("open_issue", {
        ...REPO,
        title: "t",
        markdown,
        images,
      });
      expect(said.refused, markdown).toBe(true);
      expect(said.text, markdown).toContain("gives one image, image:1");
    }
    // An edit replaces the whole text, so images alone would take its place.
    for (const [tool, args, named] of [
      ["update_issue", { ...REPO, number: 7, state: "closed" }, "markdown"],
      ["edit_comment", { ...REPO, comment: 9, pin: true }, "markdown"],
      ["update_pull_request", { ...REPO, number: 8, draft: true }, "body"],
    ] as const) {
      const said = await call(tool, { ...args, images });
      expect(said.refused, tool).toBe(true);
      expect(said.text, tool).toContain("give " + named + " too");
    }
    expect(ids).toEqual([]);
    expect(repoWork(w)).toEqual([]);
    // Written about, in code or as words, it's text like any other.
    for (const markdown of [
      "Write `![x](image:1)` where it goes",
      "the container (image:1) stopped",
    ])
      expect(
        (await call("comment", { ...REPO, number: 7, markdown })).refused,
        markdown,
      ).toBe(false);
  });

  it("comment says when it leaves an agent assigned there for its next turn, and nothing when it doesn't (githost#1106)", async () => {
    const says = async (waits?: readonly number[]) => {
      const w = fakeWorld({
        repo: (s) =>
          s.path === "/issues/7/comments"
            ? {
                status: 201,
                body: {
                  ...COMMENT,
                  ...(waits === undefined ? {} : { waits }),
                } satisfies Issues.CommentVal,
              }
            : repoAnswer(s),
      });
      const r = await callTool(w, w.accounts.person.token, "comment", {
        repo: "mona/kiosk",
        number: 7,
        markdown: "It's broken on my phone.",
      });
      return JSON.stringify(r.body);
    };
    expect(await says([SCOUT])).toContain(
      "The agent assigned here isn't woken by this",
    );
    expect(await says([SCOUT, SCOUT + 1])).toContain(
      "2 agents assigned here aren't woken by this",
    );
    expect(await says()).not.toContain("woken");
  });

  it("comment refuses an image given as a path without the plugin, and more than four", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const at7 = { repo: "mona/kiosk", number: 7, markdown: "look" };
    const path = await callTool(w, w.accounts.person.token, "comment", {
      ...at7,
      images: [{ path: "/tmp/shot.png" }],
    });
    expect(at(path.body, "result", "isError")).toBe(true);
    expect(JSON.stringify(path.body)).toContain("Claude Code plugin");
    const many = await callTool(w, w.accounts.person.token, "comment", {
      ...at7,
      images: Array.from({ length: 5 }, () => ({ content_base64: "iVBORw==" })),
    });
    expect(at(many.body, "result", "isError")).toBe(true);
    expect(repoWork(w).filter((c) => c.path === "/issues/7/comments")).toEqual(
      [],
    );
  });

  it("refuses a text that shows an image by its path on the writer's disk, and posts nothing", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const at7 = { repo: "mona/kiosk", number: 7 };
    const call = async (tool: string, args: Record<string, unknown>) =>
      JSON.stringify(
        (await callTool(w, w.accounts.person.token, tool, args)).body,
      );
    for (const text of [
      "![The header](/tmp/mona/shot.png)",
      "Now:\n\n![The header](/tmp/mona/images/My shot.png)",
      "![a [b]](/tmp/shot.png)".replace("[b]", "\\[b\\]"),
      "![x](./shot.png)",
      "![x](~/shot.png)",
      "![x](file:///tmp/mona/shot.png)",
      "![x](C:\\shots\\a.png)",
      '<img alt="x" src="/srv/mona/shot.png">',
      "`![x](/a.png)` and ![x](/a.png)",
    ])
      expect(await call("comment", { ...at7, markdown: text }), text).toContain(
        "a file on your disk",
      );
    const line = { path: "a.ts", line: 1, body: "![x](/tmp/shot.png)" };
    for (const [tool, args] of [
      ["open_issue", { repo: at7.repo, title: "t", markdown: line.body }],
      ["review_pull_request", { ...at7, event: "COMMENT", comments: [line] }],
    ] as const)
      expect(await call(tool, args), tool).toContain("a file on your disk");
    expect(repoWork(w)).toEqual([]);
    for (const text of [
      "![x](https://example.com/shot.png)",
      "![x](/mona/kiosk/images/0b5e5c8e-7f3a-4c1e-9d2b-3a4b5c6d7e81)",
      "![x](/mona/kiosk/raw?path=a.png)",
      "`![x](/tmp/mona/shot.png)`",
      "```\n![x](/tmp/mona/shot.png)\n```",
      "[the file](/tmp/mona/shot.png)",
      "![x](docs/shot.png)",
    ])
      expect(
        await call("comment", { ...at7, markdown: text }),
        text,
      ).not.toContain("a file on your disk");
  });

  it("takes a text as markdown or body, whichever the tool names it, and refuses two different ones", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const at7 = { repo: "mona/kiosk", number: 7 };
    const call = (tool: string, args: Readonly<Record<string, unknown>>) =>
      callTool(w, w.accounts.person.token, tool, args);
    await call("comment", { ...at7, body: "on it" });
    await call("edit_comment", {
      repo: "mona/kiosk",
      comment: 9,
      body: "done",
    });
    await call("review_pull_request", {
      repo: "mona/kiosk",
      number: 8,
      event: "COMMENT",
      markdown: "looks right",
    });
    await call("comment", { ...at7, body: "same", markdown: "same" });
    expect(repoWork(w).map((s) => at(s.body, "body"))).toEqual([
      "on it",
      "done",
      "looks right",
      "same",
    ]);
    const two = await call("comment", { ...at7, body: "one", markdown: "two" });
    expect(at(two.body, "result", "isError")).toBe(true);
    const none = await call("comment", at7);
    expect(at(none.body, "result", "isError")).toBe(true);
  });

  it("pins a comment as it's written, and pins, unpins or edits one there is (#901)", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const call = (tool: string, args: Record<string, unknown>) =>
      callTool(w, w.accounts.person.token, tool, {
        repo: "mona/kiosk",
        ...args,
      });
    await call("comment", { number: 7, markdown: "Decided.", pin: true });
    const both = await call("edit_comment", {
      comment: 9,
      markdown: "Decided again.",
      pin: true,
    });
    const down = await call("edit_comment", { comment: 9, pin: false });
    const line = await call("comment", {
      number: 7,
      in_reply_to: 3,
      markdown: "no",
      pin: true,
    });
    const neither = await call("edit_comment", { comment: 9 });
    expect(at(repoWork(w)[0]?.body, "pin")).toBe(true);
    expect(repoWork(w).map((s) => s.method + " " + s.path)).toEqual([
      "POST /issues/7/comments",
      "PATCH /issues/comments/9",
      "PUT /issues/comments/9/pin",
      "DELETE /issues/comments/9/pin",
    ]);
    expect(at(both.body, "result", "structuredContent", "pinned")).toBe(true);
    expect(at(down.body, "result", "structuredContent", "pinned")).toBe(false);
    expect(at(line.body, "result", "isError")).toBe(true);
    expect(at(neither.body, "result", "isError")).toBe(true);
  });

  it("says the text was saved when the pin after it is refused (#901)", async () => {
    const w = fakeWorld({
      repo: (s) =>
        s.path === "/issues/comments/9/pin"
          ? {
              status: 403,
              body: {
                error: { type: "forbidden", message: "Pinning needs triage." },
              },
            }
          : repoAnswer(s),
    });
    const edit = (args: Record<string, unknown>) =>
      callTool(w, w.accounts.person.token, "edit_comment", {
        repo: "mona/kiosk",
        comment: 9,
        pin: true,
        ...args,
      });
    const both = await edit({ markdown: "Decided." });
    expect(at(both.body, "result", "isError")).not.toBe(true);
    expect(JSON.stringify(both.body)).toContain("edited, but not pinned");
    expect(
      at(both.body, "result", "structuredContent", "not_pinned"),
    ).toBeTypeOf("string");
    const alone = await edit({});
    expect(at(alone.body, "result", "isError")).toBe(true);
  });

  it("names a text in each item of a list too", () => {
    const schema = {
      properties: {
        title: {},
        markdown: {},
        issues: { items: { properties: { title: {}, markdown: {} } } },
      },
    };
    expect(
      named(schema, { issues: [{ title: "A", body: "a" }, { title: "B" }] }),
    ).toEqual({ issues: [{ title: "A", markdown: "a" }, { title: "B" }] });
    expect(
      typeof named(schema, { issues: [{ body: "a", markdown: "b" }] }),
    ).toBe("string");
    // A tool that has no text to take leaves it as it is.
    const other = { properties: { repo: {} } };
    expect(named(other, { body: "a" })).toEqual({ body: "a" });
  });

  it("refuses names the directory doesn't know before calling the Repo", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const who = await callTool(w, w.accounts.person.token, "update_issue", {
      repo: "mona/kiosk",
      number: 7,
      assignees: ["nobody"],
    });
    expect(at(who.body, "result", "isError")).toBe(true);
    const where = await callTool(w, w.accounts.person.token, "comment", {
      repo: "mona/elsewhere",
      number: 7,
      markdown: "hi",
    });
    expect(at(where.body, "result", "structuredContent", "status")).toBe(404);
    const bad = await callTool(w, w.accounts.person.token, "issues", {
      repo: "kiosk",
    });
    expect(at(bad.body, "result", "isError")).toBe(true);
    expect(repoWork(w)).toEqual([]);
  });
});

describe("the watch tools", () => {
  it("watch puts the caller's watch in the repository's Repo object; unwatch removes it", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const r = await callTool(w, w.accounts.agent.token, "watch", {
      repo: "mona/kiosk",
      id: "agents",
      paths: ["**/AGENTS.md"],
      ref: "dev",
    });
    const sent = w.repoCalls().filter((s) => s.to === "repo");
    expect(sent.map((s) => [s.method, s.path])).toEqual([
      ["PUT", "/watches/agents"],
    ]);
    expect(sent[0]?.body).toEqual({ ref: "dev", paths: ["**/AGENTS.md"] });
    expect(at(r.body, "result", "structuredContent")).toEqual({
      says: 'watching **/AGENTS.md on the default branch as "agents"',
      id: "agents",
      paths: ["**/AGENTS.md"],
      ref: null,
      branch: null,
      created: true,
    });
    const u = fakeWorld({ repo: repoAnswer });
    const gone = await callTool(u, u.accounts.agent.token, "unwatch", {
      repo: "mona/kiosk",
      id: "agents",
    });
    expect(at(gone.body, "result", "structuredContent")).toEqual({
      says: "removed",
      removed: "agents",
    });
    expect(
      u
        .repoCalls()
        .filter((s) => s.to === "repo")
        .map((s) => s.method),
    ).toEqual(["DELETE"]);
  });

  it("watch waits for one thing, or says it's done already", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const sha = "a".repeat(40);
    const r = await callTool(w, w.accounts.agent.token, "watch", {
      repo: "mona/kiosk",
      id: "fix",
      commit: sha,
      why: "then merge #7",
    });
    const sent = w.repoCalls().filter((s) => s.to === "repo");
    expect(sent.map((s) => [s.method, s.path, s.body])).toEqual([
      [
        "PUT",
        "/watches/fix/once",
        { thing: "commit/" + sha, why: "then merge #7" },
      ],
    ]);
    expect(at(r.body, "result", "structuredContent")).toEqual({
      says: 'waiting for 2 builds of the commit to finish; you\'ll be told once, as "fix"',
      id: "fix",
      commit: sha,
      why: "then merge #7",
      expires_at: "1970-01-01T00:00:00.000Z",
      waits_for: "2 builds of the commit to finish",
    });
  });

  it("watch on the issue of the agent's own goal says that it isn't something to wait for (githost#1161)", async () => {
    const says = async (number: number, repository = "Mona/kiosk") => {
      const w = fakeWorld({
        repo: repoAnswer,
        account: () => ({
          status: 200,
          body: {
            goal: {
              sentence: "Index the field notes",
              body: "",
              issue: { repository, number: 12 },
              version: 1,
              state: "working",
              setBy: 101,
            },
            met: null,
          },
        }),
      });
      const r = await callTool(w, w.accounts.agent.token, "watch", {
        repo: "mona/kiosk",
        id: "fix",
        issue: number,
        why: "then tell mona",
      });
      return String(at(r.body, "result", "structuredContent", "says"));
    };
    expect(await says(12)).toMatch(/your own goal's issue/);
    expect(await says(13)).toMatch(/told once, as "fix"$/);
    expect(await says(12, "mona/till")).toMatch(/told once, as "fix"$/);
  });

  it("watch waits for a commit to go live, on production or where it's told", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const live = "b".repeat(40);
    const ask = (more: Record<string, unknown>) =>
      callTool(w, w.accounts.agent.token, "watch", {
        repo: "mona/kiosk",
        id: "fix",
        why: "then look at the page",
        ...more,
      });
    await ask({ live });
    await ask({ live, environment: "east/blue" });
    expect(repoWork(w).map((s) => at(s.body, "thing"))).toEqual([
      "live//" + live,
      "live/east%2Fblue/" + live,
    ]);
    for (const wrong of [
      { live: "bbbbbbb" },
      { live, commit: live },
      { commit: live, environment: "production" },
    ])
      expect(at((await ask(wrong)).body, "result", "isError")).toBe(true);
  });

  it("merge_pull_request says how to wait until it's live, where something has gone out before", async () => {
    const w = fakeWorld({
      repo: (s) =>
        s.path === "/pulls/7/merge"
          ? {
              status: 200,
              body: {
                ok: true,
                oid: MERGED,
                method: "merge",
                merged: true,
                bypass: null,
                production: "shop",
              } satisfies Merge.Done,
            }
          : repoAnswer(s),
    });
    const r = await callTool(w, w.accounts.person.token, "merge_pull_request", {
      repo: "mona/kiosk",
      number: 7,
    });
    const answer = at(r.body, "result", "structuredContent");
    expect(at(answer, "watch_until_live")).toEqual({
      repo: "mona/kiosk",
      id: "live-7",
      live: MERGED,
      environment: "shop",
    });
    expect(at(answer, "says")).toContain("Merged isn't live yet");
    // The argument by its own name: one agent passed `watch_until_live` itself, and was refused (githost#1138).
    expect(at(answer, "says")).toContain('`live`: "' + MERGED + '"');
  });

  it("watch on an issue or pull request with a why waits for it once instead of subscribing, and unwatch by id removes that", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const done = await callTool(w, w.accounts.agent.token, "watch", {
      repo: "mona/kiosk",
      id: "fix",
      issue: 7,
      why: "then pick up #8",
    });
    expect(at(done.body, "result", "structuredContent", "done")).toBe(
      "closed as completed",
    );
    const noId = await callTool(w, w.accounts.agent.token, "watch", {
      repo: "mona/kiosk",
      pull_request: 7,
      why: "then rebase",
    });
    expect(at(noId.body, "result", "isError")).toBe(true);
    await callTool(w, w.accounts.agent.token, "unwatch", {
      repo: "mona/kiosk",
      id: "fix",
      pull_request: 7,
    });
    expect(repoWork(w).map((s) => [s.method, s.path, s.body])).toEqual([
      [
        "PUT",
        "/watches/fix/once",
        { thing: "issue/7", why: "then pick up #8" },
      ],
      ["DELETE", "/watches/fix", null],
    ]);
  });

  it("watch on an issue subscribes to it, and unwatch unsubscribes, each one Repo call", async () => {
    const w = fakeWorld({
      repo: (s) =>
        s.path === "/issues/7/subscription" && s.method === "PUT"
          ? {
              status: 200,
              body: {
                number: 7,
                subscribed: at(s.body, "subscribed") === true,
                reason: "manual",
                at: 1,
              } satisfies Issues.Subscription,
            }
          : repoAnswer(s),
    });
    const on = await callTool(w, w.accounts.agent.token, "watch", {
      repo: "mona/kiosk",
      issue: 7,
    });
    expect(at(on.body, "result", "structuredContent")).toEqual({
      says: "subscribed to mona/kiosk#7: you hear its comments and changes while it's open, until you unwatch it (to be told only once, when it's done, give id and why instead)",
      repo: "mona/kiosk",
      number: 7,
      subscribed: true,
    });
    const off = await callTool(w, w.accounts.agent.token, "unwatch", {
      repo: "mona/kiosk",
      pull_request: 7,
    });
    expect(at(off.body, "result", "structuredContent", "subscribed")).toBe(
      false,
    );
    expect(
      w
        .repoCalls()
        .filter((s) => s.to === "repo")
        .map((s) => [s.method, s.path, s.body]),
    ).toEqual([
      ["PUT", "/issues/7/subscription", { subscribed: true }],
      ["PUT", "/issues/7/subscription", { subscribed: false }],
    ]);
  });

  it("watches lists what you follow in a repository newest first, and says where to read on (githost#1076)", async () => {
    const w = fakeWorld({
      inbox: () => ({ status: 200, body: { watches: [], next: null } }),
      repo: (s) =>
        s.path.startsWith("/subscriptions")
          ? {
              status: 200,
              body: {
                subscriptions: [
                  { number: 700, subscribed: true, reason: "comment", at: 0 },
                ] satisfies Issues.Subscription[],
                next: s.path.includes("before") ? null : 700,
              },
            }
          : repoAnswer(s),
    });
    const ask = async (more: object) =>
      at(
        (
          await callTool(w, w.accounts.agent.token, "watches", {
            repo: "mona/kiosk",
            ...more,
          })
        ).body,
        "result",
        "structuredContent",
      );
    expect(await ask({})).toEqual({
      watches: [],
      next: false,
      subscriptions: [
        {
          repo: "mona/kiosk",
          number: 700,
          reason: "comment",
          since: "1970-01-01T00:00:00.000Z",
        },
      ],
      subscriptions_next: 700,
    });
    expect(at(await ask({ before: 700 }), "subscriptions_next")).toBeNull();
    expect(
      w
        .repoCalls()
        .filter((s) => s.to === "repo")
        .map((s) => s.path),
    ).toEqual([
      "/subscriptions?limit=100",
      "/subscriptions?limit=100&before=700",
    ]);
  });

  it("refuses to wait without a why, on two things, or on a short sha, before any call", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    for (const args of [
      { run: 1 },
      { issue: 7, run: 1, why: "x" },
      { commit: "abc1234", why: "x" },
      { issue: 7, paths: ["docs/**"], why: "x" },
    ]) {
      const r = await callTool(w, w.accounts.agent.token, "watch", {
        repo: "mona/kiosk",
        id: "fix",
        ...args,
      });
      expect(at(r.body, "result", "isError"), JSON.stringify(args)).toBe(true);
    }
    expect(w.repoCalls()).toEqual([]);
  });

  it("refuses a watch without paths before any call", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const r = await callTool(w, w.accounts.agent.token, "watch", {
      repo: "mona/kiosk",
      id: "agents",
      paths: [],
    });
    expect(at(r.body, "result", "isError")).toBe(true);
    expect(w.repoCalls()).toEqual([]);
  });
});

describe("the pull request tools", () => {
  it("pull_request reads the pull and names its people", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const r = await callTool(w, w.accounts.person.token, "pull_request", {
      repo: "mona/kiosk",
      number: 7,
    });
    expect(w.repoCalls().map((s) => [s.to, s.method, s.path])).toEqual([
      ["directory", "BATCH", "3"],
      ["repo", "GET", "/pulls/7"],
      ["repo", "GET", "/pulls/7/reviews?limit=20&order=desc"],
      ["repo", "GET", "/pulls/7/threads?limit=20&order=desc"],
      ["repo", "GET", "/pulls/7/merge"],
      ["directory", "BATCH", "2"],
    ]);
    const out = at(r.body, "result", "structuredContent");
    expect([
      at(out, "auto_merge"),
      at(out, "approval_merges"),
      at(out, "base_since"),
    ]).toEqual([null, false, null]);
    expect(at(out, "author")).toBe("mona/scout");
    expect(at(out, "waiting_on")).toEqual({
      kind: "reviewers",
      logins: ["hubot"],
    });
    expect(at(out, "head")).toEqual({ ref: "fix", sha: HEAD, repo_id: 501 });
    expect(at(out, "url")).toMatch(/\/mona\/kiosk\/pull\/7$/);
  });

  it("pull_request names no source repository where it was copied from GitHub, from a fork there (githost#605)", async () => {
    const w = fakeWorld({
      repo: (sent) =>
        sent.path === "/pulls/7"
          ? {
              status: 200,
              body: {
                ...PULL,
                head: { ...PULL.head, repoId: Pulls.NEVER_HERE, goneAt: 1 },
              } satisfies Pulls.Stored,
            }
          : repoAnswer(sent),
    });
    const r = await callTool(w, w.accounts.person.token, "pull_request", {
      repo: "mona/kiosk",
      number: 7,
    });
    expect(at(r.body, "result", "structuredContent", "head")).toEqual({
      ref: "fix",
      sha: HEAD,
      repo_id: null,
    });
  });

  it("pull_request says that approving it merges it, and what base its reader last read it on (githost#971, githost#972)", async () => {
    const w = fakeWorld({
      repo: (sent) => {
        const a = repoAnswer(sent);
        if (sent.path !== "/pulls/7/merge" || a.status !== 200) return a;
        const box: Merge.MergeBox = {
          ...(a.body as Merge.MergeBox),
          autoMerge: {
            enabledBy: { accountId: SCOUT, ownerId: 101 },
            enabledAt: Date.UTC(2026, 11, 23),
            method: "squash",
            commitTitle: null,
            commitMessage: null,
          },
          approvalMerges: true,
          baseSince: {
            ref: "low",
            oid: BASE,
            by: SCOUT,
            at: Date.UTC(2026, 11, 22),
            read: HEAD,
            reviewId: 9,
          },
        };
        return { ...a, body: box };
      },
    });
    const r = await callTool(w, w.accounts.person.token, "pull_request", {
      repo: "mona/kiosk",
      number: 7,
    });
    expect(at(r.body, "result", "structuredContent")).toMatchObject({
      auto_merge: {
        enabled_by: "mona/scout",
        enabled_at: "2026-12-23T00:00:00.000Z",
        method: "squash",
      },
      approval_merges: true,
      base_since: {
        base: { ref: "low", sha: BASE },
        changed_by: "mona/scout",
        changed_at: "2026-12-22T00:00:00.000Z",
        read_sha: HEAD,
        your_review: 9,
      },
    });
  });

  it("pull_request leaves its notification unread while the conversation has comments, which it doesn't give, and for an older page (githost#794)", async () => {
    const reads = async (
      comments: number,
      args: Readonly<Record<string, string>>,
    ): Promise<boolean> => {
      const w = fakeWorld({
        repo: (sent) => {
          const a = repoAnswer(sent);
          return sent.path === "/pulls/7" && a.status === 200
            ? {
                ...a,
                body: { ...PULL, issue: { ...PULL.issue, comments } },
              }
            : a;
        },
      });
      await callTool(w, w.accounts.person.token, "pull_request", {
        repo: "mona/kiosk",
        number: 7,
        ...args,
      });
      return w.repoCalls().some((s) => s.path === "/subjects/read");
    };
    expect(await reads(0, {})).toBe(true);
    expect(await reads(1, {})).toBe(false);
    expect(await reads(0, { reviews_cursor: "12" })).toBe(false);
  });

  it("pull_request says what reviewers wrote: who, the verdict, the words, and each line's thread", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const r = await callTool(w, w.accounts.agent.token, "pull_request", {
      repo: "mona/kiosk",
      number: 7,
    });
    const out = at(r.body, "result", "structuredContent");
    expect(at(out, "reviews")).toEqual({
      items: [
        {
          id: 3,
          author: "hubot",
          state: "CHANGES_REQUESTED",
          body: "Keep the old name as an alias.",
          commit_id: BASE,
          on_current_head: false,
          submitted_at: "2026-12-03T00:00:00.000Z",
        },
      ],
      next: "3",
    });
    expect(at(out, "line_comments")).toMatchObject({
      items: [
        {
          id: 1,
          path: "src/name.ts",
          line: 12,
          side: "RIGHT",
          outdated: true,
          resolved: true,
          resolved_by: "mona",
          comments_omitted: 3,
        },
      ],
      next: null,
    });
    // The first comment says what it's about; then the latest.
    const [thread] = at(out, "line_comments", "items") as unknown[];
    const said = at(thread, "comments") as unknown[];
    expect(said.map((c) => [at(c, "author"), at(c, "body")])).toEqual([
      ["hubot", "This breaks callers."],
      ...[4, 5, 6, 7, 8, 9, 10, 11, 12].map((n) => [
        "mona/scout",
        "Reply " + String(n),
      ]),
    ]);
    expect(at(said[0], "review")).toBe(3);
  });

  it("pull_request pages one list by its own cursor, and refuses one that isn't", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const pull = { repo: "mona/kiosk", number: 7 };
    const r = await callTool(w, w.accounts.person.token, "pull_request", {
      ...pull,
      reviews_cursor: "3",
    });
    expect(
      w
        .repoCalls()
        .filter((s) => s.to === "repo")
        .map((s) => s.path),
    ).toEqual(["/pulls/7", "/pulls/7/reviews?cursor=3&limit=20&order=desc"]);
    const out = at(r.body, "result", "structuredContent");
    expect(at(out, "line_comments")).toBeUndefined();
    const bad = await callTool(w, w.accounts.person.token, "pull_request", {
      ...pull,
      line_comments_cursor: "x",
    });
    expect(at(bad.body, "result", "isError")).toBe(true);
  });

  it("open_pull_request names this repository's branches, and reads a fork's head from the fork", async () => {
    const here = fakeWorld({ repo: repoAnswer });
    await callTool(here, here.accounts.agent.token, "open_pull_request", {
      repo: "mona/kiosk",
      head: "fix",
      base: "main",
      title: "Fix",
    });
    const sent = here.repoCalls().filter((s) => s.to === "repo");
    expect(sent.map((s) => [s.name, s.method, s.path])).toEqual([
      ["r501", "POST", "/pulls"],
    ]);
    expect(at(sent[0]?.body, "head")).toEqual({ ref: "fix", repoId: 501 });
    expect(at(sent[0]?.body, "base")).toEqual({ ref: "main", repoId: 501 });

    const fork = fakeWorld({ repo: repoAnswer });
    await callTool(fork, fork.accounts.agent.token, "open_pull_request", {
      repo: "mona/kiosk",
      head: "hubot:fix",
      base: "main",
      title: "Fix",
    });
    const forkSent = fork.repoCalls().filter((s) => s.to === "repo");
    expect(forkSent.map((s) => [s.name, s.path])).toEqual([
      ["r502", "/refs?prefix=refs%2Fheads%2Ffix&limit=1"],
      ["r501", "/pulls"],
    ]);
    expect(at(forkSent[1]?.body, "head")).toEqual({
      ref: "fix",
      oid: HEAD,
      repoId: 502,
    });

    const none = fakeWorld({ repo: repoAnswer });
    const r = await callTool(
      none,
      none.accounts.agent.token,
      "open_pull_request",
      {
        repo: "mona/kiosk",
        head: "hubot:gone",
        base: "main",
        title: "Fix",
      },
    );
    expect(at(r.body, "result", "isError")).toBe(true);
    expect(none.repoCalls().filter((s) => s.path === "/pulls")).toEqual([]);
  });

  it("open_pull_request puts what whoever merges has to do at the description's end (githost#1057)", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const open = (more: Record<string, unknown>) =>
      callTool(w, w.accounts.agent.token, "open_pull_request", {
        repo: "mona/kiosk",
        head: "fix",
        base: "main",
        title: "Fix",
        body: "Closes #7.",
        ...more,
      });
    const bodies = () =>
      w
        .repoCalls()
        .filter((c) => c.path === "/pulls")
        .map((c) => at(c.body, "body"));
    await open({
      before_merge: ["Set MAIL_PASSWORD on the server"],
      after_merge: ["Tell the volunteers"],
    });
    await open({});
    expect(bodies()).toEqual([
      "Closes #7.\n\n### Before you merge\n\n- [ ] Set MAIL_PASSWORD on the server\n\n### After you merge\n\n- [ ] Tell the volunteers",
      "Closes #7.",
    ]);
    const many = await open({ before_merge: Array(6).fill("One more") });
    expect(at(many.body, "result", "isError")).toBe(true);
    expect(bodies()).toHaveLength(2);
  });

  it("update_pull_request has githost keep the lists for whoever merges, and leaves them be where it changes no words", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const update = (more: Record<string, unknown>) =>
      callTool(w, w.accounts.agent.token, "update_pull_request", {
        repo: "mona/kiosk",
        number: 7,
        ...more,
      });
    await update({ body: "Closes #7." });
    await update({ before_merge: [], after_merge: ["Tell the volunteers"] });
    await update({ title: "Fix it" });
    expect(
      w
        .repoCalls()
        .filter((c) => c.method === "PATCH")
        .map((c) => at(c.body, "mergeLists")),
    ).toEqual([{}, { before: [], after: ["Tell the volunteers"] }, undefined]);
  });

  it("open_pull_request asks whom it names to look, and says it's open though they were refused", async () => {
    const open = async (
      w: ReturnType<typeof fakeWorld>,
      more: Record<string, unknown>,
    ) => {
      const r = await callTool(w, w.accounts.agent.token, "open_pull_request", {
        repo: "mona/kiosk",
        head: "fix",
        base: "main",
        title: "Fix",
        ...more,
      });
      expect(at(r.body, "result", "isError")).not.toBe(true);
      return JSON.stringify(at(r.body, "result"));
    };
    const asks = (w: ReturnType<typeof fakeWorld>) =>
      w
        .repoCalls()
        .filter((c) => c.path.endsWith("/requested_reviewers"))
        .map((c) => [c.method, at(c.body, "reviewers")]);
    const named = fakeWorld({ repo: repoAnswer });
    expect(await open(named, { reviewers: ["mona"] })).not.toContain("nobody");
    expect(asks(named)).toEqual([["POST", [101]]]);
    const refused = fakeWorld({
      repo: (s) =>
        s.path.endsWith("/requested_reviewers")
          ? { status: 422, body: { type: "validation", message: "no" } }
          : repoAnswer(s),
    });
    expect(await open(refused, { reviewers: ["mona"] })).toContain(
      "but nobody was asked to look at it",
    );
  });

  /** The one call an agent is shown, with the arguments that apply (githost#1110). */
  const oneCall = (more: Record<string, unknown>): string =>
    ("before_merge" in more || "after_merge" in more
      ? ". Send it in one call, with every line that applies and without those that don't"
      : "") +
    ": update_pull_request " +
    JSON.stringify({ repo: "mona/kiosk", number: 7, ...more });

  it("open_pull_request tells an agent that asked nobody whom to ask, and nobody else (githost#1113)", async () => {
    const PULL = {
      repo: "mona/kiosk",
      head: "fix",
      base: "main",
      title: "Fix",
    };
    const says = async (
      w: ReturnType<typeof fakeWorld>,
      who: "agent" | "person",
      more: Record<string, unknown> = {},
    ) => {
      const r = await callTool(w, w.accounts[who].token, "open_pull_request", {
        ...PULL,
        ...more,
      });
      expect(at(r.body, "result", "isError")).not.toBe(true);
      return String(at(r.body, "result", "structuredContent", "says"));
    };
    const world = () => fakeWorld({ repo: repoAnswer, account: accountAnswer });
    const asked =
      "opened #7. You haven't asked anybody to look at it. Once it's ready for somebody to look at or merge, ask @mona, who set your goal";
    const call = oneCall({ reviewers: ["mona"] });
    expect(await says(world(), "agent")).toBe(
      asked +
        '. If it shouldn\'t be merged before some day, or they have to do something first, say that in the same call, with `before_merge`: ["Wait until March 3"]' +
        call,
    );
    // Said once: not to an agent that listed it (githost#1110).
    expect(
      await says(world(), "agent", { before_merge: ["Wait until January 1"] }),
    ).toBe(asked + call);
    expect(await says(world(), "agent", { reviewers: ["mona"] })).toBe(
      "opened #7",
    );
    expect(await says(world(), "person")).toBe("opened #7");
    const draft = fakeWorld({
      repo: (s) =>
        s.path === "/pulls"
          ? {
              status: 201,
              body: { ...Object(repoAnswer(s).body), draft: true },
            }
          : repoAnswer(s),
    });
    expect(await says(draft, "agent", { draft: true })).toBe("opened #7");
    // Open all the same when its goal can't be read, or it has none.
    for (const answer of [
      { status: 500, body: {} },
      { status: 200, body: { goal: null } },
    ]) {
      const w = fakeWorld({
        repo: repoAnswer,
        account: (s) => (s.path === "/goal" ? answer : accountAnswer(s)),
      });
      const said = await says(w, "agent");
      expect(said).toContain("ask whoever gave you the work");
      expect(said.endsWith(oneCall({ reviewers: ["<their login>"] }))).toBe(
        true,
      );
    }
  });

  it("open_pull_request asks an agent whether a site that nothing here puts online can be seen, unless it listed that (githost#1111)", async () => {
    const OFFLINE = { changes: "yes", offline: true };
    const says = async (
      who: "agent" | "person",
      more: Record<string, unknown> = {},
      answered: Record<string, unknown> = { site: OFFLINE },
      top: readonly string[] | "refused" = [],
    ) => {
      const w = fakeWorld({
        repo: (s) =>
          s.path === "/pulls"
            ? {
                status: 201,
                body: { ...Object(repoAnswer(s).body), ...answered },
              }
            : repoAnswer(s),
        reads: () =>
          top === "refused"
            ? { status: 503, body: { error: "not now" } }
            : {
                status: 200,
                body: {
                  ok: true,
                  value: {
                    ref: "fix",
                    commit: "a".repeat(40),
                    path: "",
                    entries: top.map((name) => ({
                      name,
                      path: name,
                      type: "blob",
                      mode: "100644",
                      oid: "c".repeat(40),
                      size: 9,
                    })),
                    truncated: false,
                    total: top.length,
                  },
                },
              },
        account: accountAnswer,
      });
      const r = await callTool(w, w.accounts[who].token, "open_pull_request", {
        repo: "mona/kiosk",
        head: "fix",
        base: "main",
        title: "Plum cake",
        ...more,
      });
      expect(at(r.body, "result", "isError")).not.toBe(true);
      return String(at(r.body, "result", "structuredContent", "says"));
    };
    const none = { before_merge: [] };
    const asked = await says("agent", { reviewers: ["mona"], ...none });
    expect(asked).toMatch(
      /^opened #7\. Nothing on githost puts this site online.*Can they see it anywhere yet\?.*list it in `after_merge`\. How to put it online.*`curl -s https?:\/\/\S+\/docs\/using\/put-a-site-online\.txt`.*Never ask them to send you a key\. /,
    );
    const after_merge = [
      "Nothing on githost puts this site online yet. If people can't see it anywhere, ask me to set that up",
    ];
    expect(asked.endsWith(oneCall({ after_merge }))).toBe(true);
    // Beside whom to ask and what may have to come first: a site's change often waits for a day (githost#1110).
    const both = await says("agent");
    expect(both).toContain("ask @mona, who set your goal");
    expect(both).toContain("Nothing on githost puts this site online");
    // And what it guessed at: no words of its own need say so, and what to write is left blank (githost#1166).
    const guessed = "Did you settle something yourself that nobody told you";
    const before_merge = [YOUR_GUESS];
    expect(both).toContain(guessed);
    expect(
      both.endsWith(
        oneCall({ reviewers: ["mona"], before_merge, after_merge }),
      ),
    ).toBe(true);
    // A site that's online already is asked that alone.
    const online = { site: { changes: "yes", offline: false } };
    const there = await says("agent", { reviewers: ["mona"] }, online);
    expect(there).toContain(guessed);
    expect(there.endsWith(oneCall({ before_merge }))).toBe(true);
    expect(there).not.toContain("Nothing on githost");
    expect(await says("agent", { reviewers: ["mona"], ...none }, online)).toBe(
      "opened #7",
    );
    const quiet = "Nothing on githost";
    expect(
      await says("agent", { after_merge: ["Tell the volunteers"] }),
    ).not.toContain(quiet);
    expect(await says("person")).toBe("opened #7");
    // A repository's object still at the release before says nothing of it.
    expect(await says("agent", {}, {})).not.toContain(quiet);
    expect(
      await says("agent", {}, { site: { changes: "no", offline: false } }),
    ).not.toContain(quiet);
    // A calendar's page can be all script: it's a site's change where the repository has a page.
    const script = { site: { changes: "if-a-page", offline: true } };
    for (const page of [
      "index.html",
      ".eleventy.js",
      "eleventy.config.mjs",
      "astro.config.ts",
      "_config.yml",
      "hugo.toml",
    ])
      expect(
        await says("agent", {}, script, ["README.md", page]),
        page,
      ).toContain(quiet);
    for (const top of [["next.md", "server.js"], "refused"] as const)
      expect(await says("agent", {}, script, top)).not.toContain(quiet);
  });

  it("open_pull_request asks an agent that names a day to come, or whose issue does, whether to wait for it (githost#1110)", async () => {
    // The first of the month after next is always to come, and within the half year that's looked at.
    const now = new Date();
    const next = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 2, 1),
    );
    const day =
      next.toLocaleString("en-US", { month: "long", timeZone: "UTC" }) + " 1";
    const says = async (
      more: Record<string, unknown>,
      {
        who = "agent",
        issue = null,
        body = "",
      }: {
        who?: "agent" | "person";
        issue?: Goal.Issue | null;
        body?: string;
      } = {},
    ) => {
      const w = fakeWorld({
        repo: (s) =>
          s.path === "/issues/7" && s.method === "GET"
            ? { status: 200, body: { ...ISSUE, body } }
            : repoAnswer(s),
        account: (s) => {
          const answer = goalAnswer(s);
          return s.path === "/goal"
            ? {
                status: 200,
                body: {
                  ...answer,
                  goal: answer.goal === null ? null : { ...answer.goal, issue },
                },
              }
            : accountAnswer(s);
        },
      });
      const r = await callTool(w, w.accounts[who].token, "open_pull_request", {
        repo: "mona/kiosk",
        head: "fix",
        base: "main",
        title: "New prices",
        reviewers: ["mona"],
        ...more,
      });
      return String(at(r.body, "result", "structuredContent", "says"));
    };
    const wait = "Wait until " + day;
    const dated = (where: string) =>
      `${where} speaks of "${day}". If merging before then could put something wrong in front of people, keep that line in \`before_merge\``;
    const hint = (where: string) =>
      "opened #7. " + dated(where) + oneCall({ before_merge: [wait] });
    expect(await says({ title: "New prices from " + day })).toBe(hint("It"));
    expect(await says({ body: "From " + day })).toBe(hint("It"));
    const inIssue = {
      issue: { repository: "mona/kiosk", number: 7 },
      body: "From " + day,
    };
    expect(await says({}, inIssue)).toBe(hint("Your goal's issue, #7,"));
    // Another repository's issue isn't read, and nothing is said where nothing is named or the day was given.
    expect(
      await says(
        {},
        { ...inIssue, issue: { repository: "mona/other", number: 7 } },
      ),
    ).toBe("opened #7");
    expect(await says({})).toBe("opened #7");
    expect(await says({ before_merge: ["Wait"] }, inIssue)).toBe("opened #7");
    expect(await says({ before_merge: [] }, inIssue)).toBe("opened #7");
    // What it asks for in its own words is the same question, with or without a day.
    const confirm = "Please confirm the 19% on gift cards.";
    const wrote = `You wrote: “${confirm}” List it in \`before_merge\` if it could be wrong in front of people`;
    expect(await says({ body: "New prices. " + confirm })).toBe(
      "opened #7. " + wrote + oneCall({ before_merge: [confirm] }),
    );
    expect(await says({ body: confirm }, inIssue)).toBe(
      `opened #7. ${dated("Your goal's issue, #7,")}. ${wrote}` +
        oneCall({ before_merge: [wait, confirm] }),
    );
    // A day that's only named isn't filled in: one such line cost two right ones beside it (githost#1166).
    const named = await says({ body: `The page now says "${day}".` });
    expect(named).toContain(`say so in \`before_merge\`: "${wait}"`);
    expect(named.endsWith(oneCall({}))).toBe(true);
    expect(await says({ body: confirm, before_merge: [] })).toBe("opened #7");
    expect(
      await says({ title: "New prices from " + day }, { who: "person" }),
    ).toBe("opened #7");
  });

  it("refuses the blank githost gave an agent to fill in, sent back as it was (githost#1166)", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const PULL = {
      repo: "mona/kiosk",
      head: "fix",
      base: "main",
      title: "Fix",
    };
    for (const [tool, args] of [
      ["open_pull_request", PULL],
      ["update_pull_request", { repo: "mona/kiosk", number: 7 }],
    ] as const)
      for (const field of ["before_merge", "after_merge"]) {
        const r = await callTool(w, w.accounts.agent.token, tool, {
          ...args,
          [field]: ["Check the rate", YOUR_GUESS],
        });
        expect(at(r.body, "result", "isError")).toBe(true);
        expect(JSON.stringify(r.body)).toContain("write what you chose");
      }
    expect(w.repoCalls().filter((s) => s.method !== "GET")).toEqual([]);
  });

  it("update_pull_request sends a new base with its tip; review_pull_request needs a body to ask for changes", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    await callTool(w, w.accounts.person.token, "update_pull_request", {
      repo: "mona/kiosk",
      number: 7,
      base: "next",
    });
    const patch = w.repoCalls().find((s) => s.method === "PATCH");
    expect(at(patch?.body, "base")).toEqual({
      ref: "next",
      oid: HEAD,
      repoId: 501,
    });
    const r = await callTool(
      w,
      w.accounts.person.token,
      "review_pull_request",
      {
        repo: "mona/kiosk",
        number: 7,
        event: "REQUEST_CHANGES",
      },
    );
    expect(at(r.body, "result", "isError")).toBe(true);
    expect(w.repoCalls().filter((s) => s.path === "/pulls/7/reviews")).toEqual(
      [],
    );
  });
});

describe("handing a review on", () => {
  it("update_pull_request asks the new reviewers, then withdraws the requests it's told to, by id", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const r = await callTool(
      w,
      w.accounts.person.token,
      "update_pull_request",
      {
        repo: "mona/kiosk",
        number: 7,
        reviewers: ["hubot"],
        remove_reviewers: ["mona"],
      },
    );
    expect(at(r.body, "result", "isError")).not.toBe(true);
    const calls = w
      .repoCalls()
      .filter((c) => c.path === "/pulls/7/requested_reviewers");
    expect(calls.map((c) => [c.method, at(c.body, "reviewers")])).toEqual([
      ["POST", [102]],
      ["DELETE", [101]],
    ]);
    // Nothing else changed, so no edit.
    expect(w.repoCalls().filter((c) => c.method === "PATCH")).toEqual([]);
  });

  it("update_pull_request keeps the request where it was when the new reviewer is refused", async () => {
    const w = fakeWorld({
      repo: (s) =>
        s.path === "/pulls/7/requested_reviewers" && s.method === "POST"
          ? { status: 422, body: { type: "validation", message: "no" } }
          : repoAnswer(s),
    });
    const r = await callTool(
      w,
      w.accounts.person.token,
      "update_pull_request",
      {
        repo: "mona/kiosk",
        number: 7,
        reviewers: ["hubot"],
        remove_reviewers: ["mona"],
      },
    );
    expect(at(r.body, "result", "isError")).toBe(true);
    expect(w.repoCalls().filter((c) => c.method === "DELETE")).toEqual([]);
  });

  it("update_pull_request refuses empty reviewer lists and nothing else", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const r = await callTool(
      w,
      w.accounts.person.token,
      "update_pull_request",
      {
        repo: "mona/kiosk",
        number: 7,
        reviewers: [],
      },
    );
    expect(at(r.body, "result", "isError")).toBe(true);
    expect(w.repoCalls()).toEqual([]);
  });

  it("update_pull_request refuses a reviewer it can't name", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const r = await callTool(
      w,
      w.accounts.person.token,
      "update_pull_request",
      {
        repo: "mona/kiosk",
        number: 7,
        reviewers: ["nobody-here"],
      },
    );
    expect(at(r.body, "result", "isError")).toBe(true);
    expect(
      w.repoCalls().filter((c) => c.path === "/pulls/7/requested_reviewers"),
    ).toEqual([]);
  });
});

describe("comments on a pull request's lines", () => {
  const at7 = { repo: "mona/kiosk", number: 7 };

  it("review_pull_request sends each on its line, whom it mentions its own, and needs no body then", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const r = await callTool(
      w,
      w.accounts.person.token,
      "review_pull_request",
      {
        ...at7,
        event: "REQUEST_CHANGES",
        commit_id: HEAD,
        comments: [
          { path: "src/a.ts", line: 4, body: "Off by one." },
          { path: "src/c.ts", whole_file: true, body: "Belongs in lib." },
          {
            path: "src/b.ts",
            line: 9,
            start_line: 7,
            side: "LEFT",
            markdown: "@mona/scout, why did this go?",
          },
        ],
      },
    );
    expect(at(r.body, "result", "isError")).toBeUndefined();
    expect(at(r.body, "result", "structuredContent", "line_comments")).toBe(3);
    const sent = w.repoCalls().find((s) => s.path === "/pulls/7/reviews");
    expect(sent?.body).toEqual({
      event: "REQUEST_CHANGES",
      commitOid: HEAD,
      sentId: expect.any(String) as unknown,
      comments: [
        { path: "src/a.ts", line: 4, side: "RIGHT", body: "Off by one." },
        { path: "src/c.ts", line: null, body: "Belongs in lib." },
        {
          path: "src/b.ts",
          line: 9,
          startLine: 7,
          side: "LEFT",
          body: "@mona/scout, why did this go?",
          mentions: [SCOUT],
        },
      ],
    });
  });

  it("review_pull_request keeps a review pending without an event, telling nobody, and submits it by its id", async () => {
    const DRAFT: Pulls.ReviewVal = {
      repoId: 501,
      reviewId: 9,
      pull: 7,
      author: { accountId: 101, ownerId: null },
      authorRelation: "owner",
      state: "PENDING",
      body: "@mona/scout, a look?",
      commitOid: HEAD,
      revision: null,
      submittedAt: null,
      version: "v1",
    };
    const w = fakeWorld({
      repo: (s) => {
        if (s.path === "/pulls/7/reviews" && at(s.body, "event") === undefined)
          return { status: 200, body: DRAFT };
        if (s.path === "/pulls/7/reviews/pending")
          return {
            status: 200,
            body: {
              review: DRAFT,
              comments: [
                {
                  commentId: 1,
                  path: "src/a.ts",
                  line: 4,
                  side: "RIGHT",
                  commitOid: "a".repeat(40),
                  at: { line: 4, startLine: null },
                  body: "@mona/scout again",
                },
              ],
            } satisfies Pulls.PendingReviewVal,
          };
        if (
          s.method === "POST" &&
          s.path === "/pulls/7/reviews/pending/comments"
        )
          return {
            status: 201,
            body: {
              review: DRAFT,
              comments: [
                {
                  commentId: 1,
                  path: "src/a.ts",
                  line: 4,
                  side: "RIGHT",
                  commitOid: "a".repeat(40),
                  at: { line: 4, startLine: null },
                  body: "x",
                },
                {
                  commentId: 2,
                  path: "src/b.ts",
                  line: 2,
                  side: "RIGHT",
                  commitOid: "a".repeat(40),
                  at: { line: 2, startLine: null },
                  body: "y",
                },
              ],
            } satisfies Pulls.PendingReviewVal,
          };
        if (s.path === "/pulls/7/reviews/pending/events")
          return {
            status: 200,
            body: {
              ...DRAFT,
              state: "APPROVED",
              revision: 1,
              submittedAt: 1,
            } satisfies Pulls.ReviewVal,
          };
        return repoAnswer(s);
      },
    });
    const call = (args: Readonly<Record<string, unknown>>) =>
      callTool(w, w.accounts.person.token, "review_pull_request", {
        ...at7,
        ...args,
      });
    const kept = await call({
      body: "@mona/scout, a look?",
      comments: [{ path: "src/a.ts", line: 4, body: "@mona/scout again" }],
    });
    expect(at(kept.body, "result", "structuredContent", "state")).toBe(
      "PENDING",
    );
    expect(
      w.repoCalls().find((s) => s.path === "/pulls/7/reviews")?.body,
    ).toEqual({
      body: "@mona/scout, a look?",
      comments: [
        { path: "src/a.ts", line: 4, side: "RIGHT", body: "@mona/scout again" },
      ],
    });
    // Adding to it: its id, comments and no event, in one write.
    const more = await call({
      review: 9,
      comments: [{ path: "src/b.ts", line: 2, body: "@mona/scout y" }],
    });
    expect(at(more.body, "result", "structuredContent", "line_comments")).toBe(
      2,
    );
    expect(
      w.repoCalls().find((s) => s.path === "/pulls/7/reviews/pending/comments")
        ?.body,
    ).toEqual({
      comments: [
        { path: "src/b.ts", line: 2, side: "RIGHT", body: "@mona/scout y" },
      ],
      review: 9,
    });
    // Submitting: the draft's own texts say whom it tells.
    const done = await call({
      review: 9,
      event: "APPROVE",
      commit_id: HEAD,
      base: "main",
    });
    expect(at(done.body, "result", "structuredContent", "state")).toBe(
      "APPROVED",
    );
    expect(
      w.repoCalls().find((s) => s.path === "/pulls/7/reviews/pending/events")
        ?.body,
    ).toEqual({
      event: "APPROVE",
      base: "main",
      mentions: [SCOUT],
      sentId: expect.stringMatching(/^[0-9a-f-]{36}$/) as string,
    });
    // Another review's id, no event, or line comments at submission: refused, nothing submitted.
    for (const args of [
      { review: 8, event: "APPROVE", commit_id: HEAD, base: "main" },
      // An approval names the commit it read, and a draft is on one already.
      { review: 9, event: "APPROVE" },
      { review: 9, event: "APPROVE", commit_id: HEAD },
      {
        review: 9,
        event: "APPROVE",
        commit_id: "b".repeat(40),
        base: "main",
      },
      { review: 9 },
      {
        review: 9,
        body: "words",
        comments: [{ path: "a", line: 1, body: "x" }],
      },
      {
        review: 9,
        event: "COMMENT",
        comments: [{ path: "src/a.ts", line: 4, body: "late" }],
      },
    ])
      expect(at((await call(args)).body, "result", "isError")).toBe(true);
    expect(
      w
        .repoCalls()
        .filter(
          (s) =>
            s.path.startsWith("/pulls/7/reviews/pending/") &&
            s.method === "POST",
        ),
    ).toHaveLength(2);
  });

  it("review_pull_request approves only the commit and base it's told were read, and says where they're found", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const refused = await callTool(
      w,
      w.accounts.person.token,
      "review_pull_request",
      { ...at7, event: "APPROVE" },
    );
    expect(at(refused.body, "result", "isError")).toBe(true);
    const said = JSON.stringify(at(refused.body, "result", "content"));
    expect(said).toContain("head.sha");
    // What else it needs is said at once, not on the next try.
    expect(said).toContain("base.ref");
    // The newest commit would only be sent straight back, unread.
    expect(said).not.toContain(HEAD);
    expect(w.repoCalls().filter((s) => s.path === "/pulls/7/reviews")).toEqual(
      [],
    );
    const half = await callTool(
      w,
      w.accounts.person.token,
      "review_pull_request",
      { ...at7, event: "APPROVE", commit_id: HEAD },
    );
    expect(JSON.stringify(at(half.body, "result", "content"))).toContain(
      "base.ref",
    );
    const done = await callTool(
      w,
      w.accounts.person.token,
      "review_pull_request",
      { ...at7, event: "APPROVE", commit_id: HEAD, base: "main" },
    );
    expect(
      w.repoCalls().find((s) => s.path === "/pulls/7/reviews")?.body,
    ).toMatchObject({ event: "APPROVE", commitOid: HEAD, base: "main" });
    // Which branch it's for.
    expect(at(done.body, "result", "structuredContent", "base")).toBe("main");
  });

  it("review_pull_request finds each text's own people, and says which teams are past the review's ten", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const review = async (body: string, comments: readonly string[]) => {
      const r = await callTool(
        w,
        w.accounts.person.token,
        "review_pull_request",
        {
          ...at7,
          event: "COMMENT",
          body,
          comments: comments.map((text, i) => ({
            path: "src/a.ts",
            line: i + 1,
            body: text,
          })),
        },
      );
      expect(at(r.body, "result", "isError")).toBeUndefined();
      return JSON.stringify(at(r.body, "result", "content"));
    };
    const crowd = (from: number, to: number, of = "@p") =>
      Array.from({ length: to - from + 1 }, (_, i) => of + String(from + i));
    // 20 in the summary, whose fence is never closed, and one more person in a comment.
    const said = await review(crowd(1, 20).join(" ") + "\n```\nlog", [
      "@mona/scout, look",
    ]);
    expect(said).not.toContain("Not told");
    const sent = w.repoCalls().find((s) => s.path === "/pulls/7/reviews");
    expect(sent?.body).toMatchObject({ comments: [{ mentions: [SCOUT] }] });
    // Sixteen teams between two comments: each text is inside its own limit, the review isn't.
    expect(
      await review("Two things.", [
        crowd(1, 8, "@mona/t").join(" "),
        crowd(9, 16, "@mona/t").join(" "),
      ]),
    ).toContain(
      "Not told: @mona/t11, @mona/t12, @mona/t13, @mona/t14, @mona/t15, @mona/t16.",
    );
  });

  it("review_pull_request refuses one that isn't on a line, saying which, before anything is sent", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    for (const [comments, why] of [
      [
        [
          { path: "a", line: 1, body: "x" },
          { path: "a", body: "x" },
        ],
        "[1]",
      ],
      [[{ path: "a", line: 0, body: "x" }], "[0]"],
      [[{ path: "a", line: 1, whole_file: true, body: "x" }], "not both"],
      [[{ path: "a", line: 1, body: "x", side: "BOTH" }], "side"],
      [[{ line: 1, body: "x" }], "path"],
      ["a.ts:4", "list"],
    ] as const) {
      const r = await callTool(
        w,
        w.accounts.person.token,
        "review_pull_request",
        { ...at7, event: "COMMENT", comments },
      );
      expect(at(r.body, "result", "isError")).toBe(true);
      expect(
        String(at(r.body, "result", "structuredContent", "error")),
      ).toContain(why);
    }
    expect(w.repoCalls().filter((s) => s.to === "repo")).toEqual([]);
  });

  it("comment answers one in its thread and settles it, and says so when it can't settle it", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const say = (args: Readonly<Record<string, unknown>>) =>
      callTool(w, w.accounts.person.token, "comment", {
        ...at7,
        markdown: "Fixed.",
        ...args,
      });
    const settled = await say({ in_reply_to: 11, resolve: true });
    expect(at(settled.body, "result", "structuredContent")).toMatchObject({
      id: 12,
      path: "src/a.ts",
      line: 4,
      resolved: true,
    });
    expect(at(settled.body, "result", "structuredContent", "url")).toMatch(
      /^https?:\/\/[^/]+\/mona\/kiosk\/pull\/7#discussion_r12$/,
    );
    expect(
      w
        .repoCalls()
        .filter((s) => s.to === "repo")
        .map((s) => [s.method, s.path, s.body]),
    ).toMatchObject([
      ["POST", "/pulls/7/comments", { inReplyTo: 11, body: "Fixed." }],
      ["PUT", "/pulls/comments/11/resolution", { resolved: true }],
    ]);
    // The answer was made: an error would have it made again.
    const refused = await say({ in_reply_to: 13, resolve: true });
    expect(at(refused.body, "result", "isError")).toBeUndefined();
    expect(at(refused.body, "result", "structuredContent")).toMatchObject({
      id: 12,
      resolved: false,
      not_resolved: "this conversation is locked",
    });
    const later = await say({ in_reply_to: 14, resolve: true });
    expect(at(later.body, "result", "isError")).toBeUndefined();
    const answer = at(later.body, "result", "structuredContent");
    expect(answer).toMatchObject({ id: 12, resolved: false });
    expect(String(at(answer, "not_resolved"))).toContain("no text");
    // As it says: without text, only the thread is settled.
    const before = w.repoCalls().filter((s) => s.to === "repo").length;
    const only = await callTool(w, w.accounts.person.token, "comment", {
      ...at7,
      in_reply_to: 11,
      resolve: true,
    });
    expect(at(only.body, "result", "structuredContent")).toEqual({
      says: "settled",
      number: 7,
      resolved: true,
    });
    expect(
      w
        .repoCalls()
        .filter((s) => s.to === "repo")
        .slice(before)
        .map((s) => s.path),
    ).toEqual(["/pulls/comments/11", "/pulls/comments/11/resolution"]);
    const other = await callTool(w, w.accounts.person.token, "comment", {
      repo: "mona/kiosk",
      number: 8,
      in_reply_to: 11,
      resolve: true,
    });
    expect(at(other.body, "result", "structuredContent", "error")).toBe(
      "comment 11 is on #7, not #8",
    );
    const silent = await callTool(w, w.accounts.person.token, "comment", {
      ...at7,
      in_reply_to: 11,
    });
    expect(at(silent.body, "result", "isError")).toBe(true);
    const alone = await say({ resolve: true });
    expect(at(alone.body, "result", "isError")).toBe(true);
  });
});

describe("the merge tools", () => {
  it("merge_pull_request merges now at the head given, arms auto-merge without one, and queues", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const merged = await callTool(
      w,
      w.accounts.person.token,
      "merge_pull_request",
      { repo: "mona/kiosk", number: 7, merge_method: "squash", sha: HEAD },
    );
    expect(at(merged.body, "result", "structuredContent")).toMatchObject({
      merged: true,
      sha: MERGED,
    });
    const put = w.repoCalls().find((c) => c.path === "/pulls/7/merge");
    expect(put?.method).toBe("PUT");
    expect(put?.body).toEqual({ method: "squash", sha: HEAD });

    const armed = await callTool(
      w,
      w.accounts.person.token,
      "merge_pull_request",
      { repo: "mona/kiosk", number: 7, when: "auto", commit_title: "Fix" },
    );
    expect(at(armed.body, "result", "structuredContent", "auto_merge")).toEqual(
      { method: "merge", commit_title: "Fix", commit_message: null },
    );
    const refused = await callTool(
      w,
      w.accounts.person.token,
      "merge_pull_request",
      { repo: "mona/kiosk", number: 7, when: "auto", sha: HEAD },
    );
    expect(at(refused.body, "result", "isError")).toBe(true);
    const queued = await callTool(
      w,
      w.accounts.person.token,
      "merge_pull_request",
      { repo: "mona/kiosk", number: 7, when: "queue", sha: HEAD },
    );
    expect(at(queued.body, "result", "structuredContent", "queued")).toEqual({
      base: "main",
      position: 2,
      state: "QUEUED",
      head: HEAD,
      enqueued_at: "2026-12-03T00:00:00.000Z",
    });
    expect(
      w.repoCalls().find((c) => c.path === "/pulls/7/queue")?.body,
    ).toEqual({ expectedHead: HEAD });
    const methodQueued = await callTool(
      w,
      w.accounts.person.token,
      "merge_pull_request",
      { repo: "mona/kiosk", number: 7, when: "queue", merge_method: "squash" },
    );
    expect(at(methodQueued.body, "result", "isError")).toBe(true);
    expect(
      w.repoCalls().filter((c) => c.path === "/pulls/7/auto-merge"),
    ).toHaveLength(1);
  });

  it("merge_pull_request says each blocker and its hint when the gate refuses, within its bound", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const r = await callTool(w, w.accounts.person.token, "merge_pull_request", {
      repo: "mona/kiosk",
      number: 7,
      sha: BLOCKED,
    });
    expect(at(r.body, "result", "isError")).toBe(true);
    expect(at(r.body, "result", "structuredContent")).toMatchObject({
      mergeable_state: "blocked",
      merge_blockers: [
        {
          rule: REVIEWS_BLOCKER.rule,
          reason: REVIEWS_BLOCKER.reason,
          hint: REVIEWS_BLOCKER.hint,
        },
      ],
    });
    const calls = repoWork(w);
    expect(calls.map((c) => c.method + " " + c.path)).toEqual([
      "PUT /pulls/7/merge",
      "GET /pulls/7/merge",
    ]);
    // Its bound, and the read that follows an error.
    const tool = ALL_TOOLS.find((t) => t.name === "merge_pull_request");
    expect(w.repoCalls().length).toBeLessThanOrEqual((tool?.bound ?? 0) + 1);
  });

  it("cancel_merge stops it whichever way it waits: out of the merge queue, and auto-merge off", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const off = await callTool(w, w.accounts.person.token, "cancel_merge", {
      repo: "mona/kiosk",
      number: 7,
    });
    expect(at(off.body, "result", "isError")).toBeUndefined();
    expect(
      w
        .repoCalls()
        .filter((c) => c.method === "DELETE")
        .map((c) => c.path),
    ).toEqual(["/pulls/7/queue", "/pulls/7/auto-merge"]);
  });
});

describe("the supervisor tools", () => {
  it("agents reads the tree below the caller: a person's from the top, an agent's below it, or below `under`", async () => {
    const w = fakeWorld({
      account: accountAnswer,
      reads: answerFor,
      tenant: tenantAnswer,
    });
    const r = await callTool(w, w.accounts.person.token, "agents", {});
    expect(at(r.body, "result", "structuredContent")).toMatchObject({
      agents: [
        {
          login: "mona/scout",
          depth: 1,
          creator: "mona",
          children: 0,
          state: "running",
          on: "mona/kiosk#7",
          may_start: true,
          // Why it isn't running, as a cause, from its owner's Tenant.
          now: {
            state: "none",
            cause: "fetch-failed",
            at: "2026-12-16T09:00:00.000Z",
          },
          // Whether it's moving, in the same call: what it last said, when it last did something, its goal (#910).
          said: {
            text: "Reading the logs",
            at: "2026-12-16T08:00:00.000Z",
            cut: true,
          },
          last_active_at: "2026-12-16T08:30:00.000Z",
          goal: {
            sentence: "Keep main green",
            state: "says_done",
            may_answer: true,
          },
        },
      ],
      next: null,
    });
    expect(w.repoCalls().filter((c) => c.to === "tenant")).toHaveLength(1);
    expect(at(r.body, "result", "structuredContent", "now_unread")).toBe(
      undefined,
    );
    expect(
      at(
        r.body,
        "result",
        "structuredContent",
        "agents",
        0,
        "waiting_for_place",
      ),
    ).toBeUndefined();
    // One waiting for a place among its owner's agents at once says so (#452).
    const q = fakeWorld({
      account: accountAnswer,
      reads: answerFor,
      tenant: (s) =>
        s.path.startsWith("/feed/agents/now?")
          ? {
              status: 200,
              body: {
                agents: [
                  {
                    agentId: SCOUT_FAILED.agentId,
                    now: null,
                    waitsForPlace: true,
                    stands: null,
                    asks: null,
                    said: null,
                    lastActiveAt: null,
                    goal: null,
                  },
                ],
                refused: [],
              } satisfies Tenant.Feed.AgentsNowAnswer,
            }
          : tenantAnswer(s),
    });
    expect(
      at(
        (await callTool(q, q.accounts.person.token, "agents", {})).body,
        "result",
        "structuredContent",
        "agents",
        0,
        "waiting_for_place",
      ),
    ).toBe(true);
    // One that can't go on without somebody says whom, since when and where it asked (#373).
    const k = fakeWorld({
      account: accountAnswer,
      reads: answerFor,
      tenant: (s) =>
        s.path.startsWith("/feed/agents/now?")
          ? {
              status: 200,
              body: {
                agents: [
                  {
                    agentId: SCOUT_FAILED.agentId,
                    now: null,
                    waitsForPlace: false,
                    stands: null,
                    asks: {
                      account: 102,
                      at: Date.UTC(2026, 11, 3),
                      on: "mention",
                      repoId: 501,
                      thing: "pull/7",
                      machine: null,
                      machineName: null,
                    },
                    said: null,
                    lastActiveAt: null,
                    goal: null,
                  },
                ],
                refused: [],
              } satisfies Tenant.Feed.AgentsNowAnswer,
            }
          : tenantAnswer(s),
    });
    expect(
      at(
        (await callTool(k, k.accounts.person.token, "agents", {})).body,
        "result",
        "structuredContent",
        "agents",
        0,
        "waiting_for",
      ),
    ).toEqual({
      who: "hubot",
      since: "2026-12-03T00:00:00.000Z",
      on: "mention",
      url: expect.stringMatching(/\/mona\/kiosk\/pull\/7$/) as unknown,
    });
    // One read of the repositories, its goal's and the question's together.
    expect(
      k.repoCalls().filter((c) => c.path === "/reads/readable"),
    ).toHaveLength(1);
    // Where `now` couldn't be read, it's left out and said so: null would read as no session.
    for (const answer of [
      {
        status: 200,
        body: {
          agents: [],
          refused: [SCOUT_FAILED.agentId],
        } satisfies Tenant.Feed.AgentsNowAnswer,
      },
      { status: 404, body: { message: "Not Found" } },
    ]) {
      const n = fakeWorld({
        account: accountAnswer,
        reads: answerFor,
        tenant: (s) =>
          s.path.startsWith("/feed/agents/now?") ? answer : tenantAnswer(s),
      });
      const out = at(
        (await callTool(n, n.accounts.person.token, "agents", {})).body,
        "result",
        "structuredContent",
      );
      expect(at(out, "agents", 0, "login")).toBe("mona/scout");
      expect(at(out, "agents", 0, "now")).toBeUndefined();
      expect(at(out, "now_unread")).toMatch(/left out for 1 of these/);
    }
    const asked = (world: ReturnType<typeof fakeWorld>) =>
      world
        .repoCalls()
        .find((c) => c.to === "account" && c.path.startsWith("/agents?"))?.path;
    expect(asked(w)).toBe("/agents?tree=1&limit=50&state=active");
    // An agent: below itself; with `under`, below that one (auth judges it's below the caller).
    const a = fakeWorld({ account: accountAnswer });
    await callTool(a, a.accounts.agent.token, "agents", { depth: 2 });
    expect(asked(a)).toMatch(
      /^\/agents\?tree=1&under=\d+&depth=2&limit=50&state=active$/,
    );
    const u = fakeWorld({ account: accountAnswer });
    await callTool(u, u.accounts.person.token, "agents", { under: "scout" });
    expect(asked(u)).toBe(
      "/agents?tree=1&under=" + String(SCOUT) + "&limit=50&state=active",
    );
    expect(
      at(
        (await callTool(u, u.accounts.person.token, "agents", { depth: 9 }))
          .body,
        "result",
        "isError",
      ),
    ).toBe(true);
  });

  it("agents and timeline read an organization's tree with `org`, from the top, at its Account", async () => {
    const w = fakeWorld({ account: accountAnswer, reads: answerFor });
    await callTool(w, w.accounts.person.token, "agents", { org: "acme" });
    const tree = w
      .repoCalls()
      .find((c) => c.to === "account" && c.path.startsWith("/agents?"));
    expect(tree?.path).toBe("/agents?tree=1&limit=50&state=active");
    expect(tree?.name).toContain("103");
    // A bare `under` with `org` is that organization's agent.
    const u = fakeWorld({ account: accountAnswer });
    const r = await callTool(u, u.accounts.person.token, "agents", {
      org: "acme",
      under: "scout",
    });
    expect(at(r.body, "result", "structuredContent", "error")).toContain(
      "acme/scout",
    );
    const t = fakeWorld({
      account: accountAnswer,
      tenant: (s) =>
        s.path.startsWith("/timeline?")
          ? {
              status: 200,
              body: {
                events: [],
                next: null,
                retainedSince: 0,
                unheard: null,
                latest: null,
                made: [],
              } satisfies Tenant.Timeline.Page,
            }
          : tenantAnswer(s),
    });
    await callTool(t, t.accounts.person.token, "timeline", { org: "acme" });
    const calls = t.repoCalls();
    expect(
      calls.find((c) => c.to === "account" && c.path.startsWith("/agents?"))
        ?.name,
    ).toContain("103");
    expect(calls.find((c) => c.path.startsWith("/timeline?"))?.name).toContain(
      "103",
    );
    // A person's login, or one that isn't there, is no organization.
    for (const org of ["hubot", "nobody"])
      expect(
        at(
          (await callTool(t, t.accounts.person.token, "agents", { org })).body,
          "result",
          "isError",
        ),
      ).toBe(true);
  });

  it("agents shows what an agent is on only where the caller reads its repository", async () => {
    const w = fakeWorld({
      // The goal is on mona/secret, which the caller doesn't read (answerFor finds mona/kiosk only).
      account: (s) =>
        s.path.startsWith("/agents?")
          ? {
              status: 200,
              body: {
                agents: [{ ...SCOUT_IN_TREE, goal: "mona/secret#4" }],
                next: null,
              } satisfies Agents.TreePage,
            }
          : accountAnswer(s),
      reads: answerFor,
      tenant: tenantAnswer,
    });
    const r = await callTool(w, w.accounts.person.token, "agents", {});
    expect(
      at(r.body, "result", "structuredContent", "agents", 0, "on"),
    ).toBeNull();
    expect(JSON.stringify(r.body)).not.toContain("secret");
    const asked = w.repoCalls().find((c) => c.path === "/reads/readable");
    expect(at(asked?.body, "names")).toEqual([
      { owner: "mona", name: "secret" },
    ]);
  });

  it("agents shows a goal in words to whoever answers for the agent, in an organization's tree too, and to no other member", async () => {
    const words = '"Find why the carriers drop at night"';
    const seen = async (mayStart: boolean, args: Record<string, unknown>) => {
      const w = fakeWorld({
        account: (s) =>
          s.path.startsWith("/agents?")
            ? {
                status: 200,
                body: {
                  agents: [
                    { ...SCOUT_IN_TREE, goal: words, mayStart },
                    { ...SCOUT_IN_TREE, goal: null, mayStart },
                  ],
                  next: null,
                } satisfies Agents.TreePage,
              }
            : accountAnswer(s),
        reads: answerFor,
        tenant: tenantAnswer,
      });
      const r = await callTool(w, w.accounts.person.token, "agents", args);
      return at(r.body, "result", "structuredContent", "agents", 0, "on");
    };
    expect(await seen(true, {})).toBe(words);
    expect(await seen(true, { org: "acme" })).toBe(words);
    expect(await seen(false, { org: "acme" })).toBeNull();
  });

  it("timeline reads the tree below the caller in one read at its home, leaving out pushes it can't read", async () => {
    const events: Tenant.Timeline.Page = {
      events: [
        {
          id: "m3",
          at: Date.UTC(2026, 11, 5),
          agentId: SCOUT,
          kind: "message",
          direction: "received",
          fromId: PERSON.id,
          fromKind: "user",
          toId: SCOUT,
          toKind: "agent",
          text: "Take the carriers next",
          session: null,
          via: null,
          steering: true,
          question: null,
          heard: null,
        },
        { id: "s4", at: SAID.at, agentId: SCOUT, kind: "status", status: SAID },
        {
          id: "p1.2",
          at: Date.UTC(2026, 11, 2),
          agentId: SCOUT,
          kind: "push",
          repoId: 501,
          ref: "refs/heads/carriers",
          before: null,
          after: "a".repeat(40),
        },
        {
          id: "a9",
          at: Date.UTC(2026, 11, 1, 12),
          agentId: SCOUT,
          kind: "act",
          act: "x1",
          what: "goal",
          by: { kind: "user", id: PERSON.id, owner: null, chain: [] },
          admin: false,
          session: null,
          why: null,
          before: null,
          after: { goal: "mona/kiosk#7" },
        },
        {
          id: "p1.1",
          at: Date.UTC(2026, 11, 1),
          agentId: SCOUT,
          kind: "push",
          repoId: 999,
          ref: "refs/heads/hidden",
          before: null,
          after: "b".repeat(40),
        },
      ],
      next: "1.1.1.1",
      retainedSince: 0,
      unheard: null,
      latest: null,
      made: [],
    };
    // With a kind newer than this tool among them: off Timeline.Event on purpose, as a newer Tenant
    // would send it.
    const later = {
      ...events,
      events: [
        ...events.events.slice(0, 4),
        {
          id: "z1",
          at: Date.UTC(2026, 11, 1, 6),
          agentId: SCOUT,
          kind: "later",
        },
        ...events.events.slice(4),
      ],
    };
    const w = fakeWorld({
      account: accountAnswer,
      reads: answerFor,
      tenant: (s) =>
        s.path.startsWith("/timeline?")
          ? { status: 200, body: later }
          : tenantAnswer(s),
    });
    const r = await callTool(w, w.accounts.person.token, "timeline", {});
    expect(at(r.body, "result", "structuredContent")).toMatchObject({
      events: [
        {
          agent: "mona/scout",
          kind: "message",
          from: { login: "mona", type: "User" },
          to: { login: "mona/scout", type: "Bot" },
          text: "Take the carriers next",
          steering: true,
          read_at: null,
          read_in: null,
        },
        {
          agent: "mona/scout",
          kind: "status",
          text: "Moving the carriers",
          issue: "mona/kiosk#7",
        },
        { kind: "push", repo: "mona/kiosk", ref: "refs/heads/carriers" },
        {
          kind: "act",
          what: "goal",
          by: { login: "mona", type: "User" },
          after: { goal: "mona/kiosk#7" },
        },
      ],
      next: "1.1.1.1",
    });
    expect(JSON.stringify(r.body)).not.toContain("hidden");
    const paths = w.repoCalls().map((c) => c.path);
    expect(paths).toContain("/agents?tree=1&limit=100");
    expect(paths).toContain(
      "/timeline?agentIds=" + String(SCOUT) + "&limit=30",
    );
    // One agent's alone: no tree, the home's own one-agent read.
    const one = fakeWorld({
      account: accountAnswer,
      tenant: (s) =>
        s.path.startsWith("/timeline?")
          ? {
              status: 200,
              body: { ...events, events: [] } satisfies Tenant.Timeline.Page,
            }
          : tenantAnswer(s),
    });
    await callTool(one, one.accounts.person.token, "timeline", {
      agent: "scout",
      kinds: ["message", "status"],
      limit: 5,
      // Says nothing of one agent, and small models send it all the same (githost#913).
      depth: 1,
    });
    const onePaths = one.repoCalls().map((c) => c.path);
    expect(onePaths.some((p) => p.startsWith("/agents?"))).toBe(false);
    expect(onePaths).toContain(
      "/timeline?accountId=" +
        String(SCOUT) +
        "&kinds=message%2Cstatus&limit=5",
    );
    for (const bad of [
      { agent: "scout", under: "scout" },
      { kinds: ["acts"] },
      { depth: 9 },
    ])
      expect(
        at(
          (await callTool(one, one.accounts.person.token, "timeline", bad))
            .body,
          "result",
          "isError",
        ),
      ).toBe(true);
  });

  it("timeline gives one agent's goals in words, a long brief's start, and reads it whole by its place (githost#581)", async () => {
    const at0 = Date.UTC(2026, 11, 5);
    const body = "Read the tide tables first. ".repeat(100);
    const page: Tenant.Timeline.Page = {
      events: [
        {
          id: "a9",
          at: at0,
          agentId: SCOUT,
          kind: "act",
          act: "x1",
          what: "goal",
          by: { kind: "user", id: PERSON.id, owner: null, chain: [] },
          admin: false,
          session: null,
          why: null,
          before: { version: 1, state: "done" },
          after: { version: 2, state: "working" },
        },
      ],
      next: null,
      retainedSince: 0,
      unheard: 0,
      latest: null,
      made: [],
    };
    const world = (status = 200) =>
      fakeWorld({
        account: (s) =>
          s.path.startsWith("/goal/history")
            ? status === 200
              ? {
                  status,
                  body: {
                    acts: [
                      {
                        seq: 4,
                        kind: "set",
                        at: at0,
                        by: PERSON.id,
                        version: 2,
                        goal: {
                          sentence: "The tide tables load",
                          body,
                          issue: { repository: "mona/kiosk", number: 7 },
                        },
                      },
                    ],
                    newest: true,
                    next: null,
                  } satisfies Goal.History,
                }
              : { status, body: { error: { type: "x", message: "x" } } }
            : accountAnswer(s),
        reads: answerFor,
        tenant: (s) =>
          s.path.startsWith("/timeline?")
            ? { status: 200, body: page }
            : tenantAnswer(s),
      });
    const ask = async (
      w: ReturnType<typeof world>,
      args: Record<string, unknown>,
    ) =>
      at(
        (await callTool(w, w.accounts.person.token, "timeline", args)).body,
        "result",
        "structuredContent",
      );
    const w = world();
    const one = await ask(w, { agent: "scout" });
    expect(at(one, "events", 0, "goal")).toEqual({
      place: 4,
      sentence: "The tide tables load",
      issue: "mona/kiosk#7",
      brief: body.slice(0, 1_500) + "…",
      brief_cut: body.length,
    });
    expect(await ask(w, { agent: "scout", open: 4 })).toMatchObject({
      by: "mona",
      goal: { place: 4, brief: body },
    });
    expect(w.repoCalls().map((c) => c.path)).toContain(
      "/goal/history?before=5&limit=1",
    );
    // Not the reader's: the act as it is, and nothing said of it. Unread: said.
    const refused = await ask(world(404), { agent: "scout" });
    expect(at(refused, "events", 0)).toMatchObject({ what: "goal" });
    expect(JSON.stringify(refused)).not.toMatch(/"goal":|goals_unread/);
    expect(await ask(world(503), { agent: "scout" })).toHaveProperty(
      "goals_unread",
    );
    // Many agents' together asks none of them: a call for each would grow with the team.
    const tree = world();
    await ask(tree, {});
    expect(
      tree.repoCalls().some((c) => c.path.startsWith("/goal/history")),
    ).toBe(false);
  });

  it("agent answers how it's getting on in one call: what it last said, and its pull requests with whose move each is (githost#583)", async () => {
    const w = fakeWorld({
      account: accountAnswer,
      tenant: tenantAnswer,
      reads: answerFor,
    });
    const r = await callTool(w, w.accounts.person.token, "agent", {
      agent: "scout",
    });
    expect(at(r.body, "result", "isError")).toBeUndefined();
    expect(at(r.body, "result", "structuredContent")).toMatchObject({
      said: { text: "Moving the carriers", at: "2026-12-03T00:00:00.000Z" },
      pull_requests: [
        {
          repo: "mona/kiosk",
          number: 7,
          state: "open",
          waits_on: { kind: "reviewers", who: ["mona"] },
          ready_to_merge: false,
        },
        { number: 8, waits_on: { kind: "author", who: ["mona/scout"] } },
      ],
    });
    const text = String(at(r.body, "result", "content", 0, "text"));
    expect(text).toContain('"Moving the carriers"');
    expect(text).toMatch(
      /Its pull request "Fix" waits for your review: \S+\/mona\/kiosk\/pull\/7 \(and 1 more open/,
    );
    const asked = w
      .repoCalls()
      .find((c) => c.path.startsWith("/reads/reviews"));
    expect(asked?.path).toContain(String(SCOUT));
  });

  it("agents and agent say how one stands in a person's words, and whose move it is (githost#1178)", async () => {
    const w = fakeWorld({
      account: accountAnswer,
      reads: answerFor,
      tenant: (s) => {
        const answer = tenantAnswer(s);
        if (!s.path.startsWith("/feed/agents/now?")) return answer;
        const { agents, refused } = answer.body as Tenant.Feed.AgentsNowAnswer;
        return {
          status: 200,
          body: {
            agents: agents.map((a) => ({
              ...a,
              stands: {
                is: "says-done",
                since: Date.UTC(2026, 11, 16, 9),
                need: "asks",
                cause: null,
                until: null,
                waits: null,
                teamWorks: null,
                unread: false,
                forYou: true,
                madeByYou: true,
              },
            })),
            refused,
          } satisfies Tenant.Feed.AgentsNowAnswer,
        };
      },
    });
    const says =
      "says its goal is done, and waits for you to say whether it is: `answer_goal`";
    const stands = {
      says,
      since: "2026-12-16T09:00:00.000Z",
      waits_for_you: true,
    };
    const all = await callTool(w, w.accounts.person.token, "agents", {});
    expect(at(all.body, "result", "structuredContent")).toMatchObject({
      says: `Of 1 agent, 1 is waiting for you. mona/scout ${says}.`,
      agents: [{ login: "mona/scout", stands }],
    });
    // The words come first: what a small model reads before the data.
    expect(
      String(at(all.body, "result", "content", 0, "text")).startsWith("Of 1"),
    ).toBe(true);
    const one = await callTool(w, w.accounts.person.token, "agent", {
      agent: "scout",
    });
    expect(at(one.body, "result", "structuredContent")).toMatchObject({
      stands,
    });
    expect(at(one.body, "result", "content", 0, "text")).toContain(says);
  });

  it("agents says who waits for the caller on another page, whom one waits for, and that revoked ones are left out (githost#1178)", async () => {
    const stands = {
      is: "waiting",
      since: null,
      need: null,
      cause: null,
      until: null,
      waits: { started: null, on: ["review"], who: 102 },
      teamWorks: null,
      unread: false,
      forYou: false,
      madeByYou: true,
    } satisfies Tenant.Feed.StandsSaid;
    const at9 = Date.UTC(2026, 11, 16, 9);
    const w = fakeWorld({
      account: (s) =>
        s.path.startsWith("/agents?")
          ? {
              status: 200,
              body: {
                agents: [SCOUT_IN_TREE],
                next: "0001",
                revoked: 53,
              } satisfies Agents.TreePage,
            }
          : accountAnswer(s),
      reads: answerFor,
      tenant: (s) => {
        const answer = tenantAnswer(s);
        if (!s.path.startsWith("/feed/agents/now?")) return answer;
        const { agents, refused } = answer.body as Tenant.Feed.AgentsNowAnswer;
        const page = agents.map((a) => ({ ...a, stands }));
        return {
          status: 200,
          body: {
            agents: page,
            refused,
            ...(s.path.includes("&needing=")
              ? {
                  needing: {
                    agents: page.map((a) => ({
                      ...a,
                      agentId: 2 ** 40 + 2,
                      stands: {
                        ...stands,
                        is: "says-done" as const,
                        since: at9,
                        need: "asks" as const,
                        waits: null,
                        forYou: true,
                      },
                    })),
                    more: false,
                  },
                }
              : {}),
          } satisfies Tenant.Feed.AgentsNowAnswer,
        };
      },
    });
    const read = async (args: Record<string, unknown>) =>
      at(
        (await callTool(w, w.accounts.person.token, "agents", args)).body,
        "result",
        "structuredContent",
      );
    const done =
      "says its goal is done, and waits for you to say whether it is: `answer_goal`";
    const first = await read({});
    expect(first).toMatchObject({
      says: `Of all of them, on every page, 1 is waiting for you. mona/lookout ${done}. On this page: 1 waiting. 53 revoked ones are left out: \`revoked\` lists them.`,
      elsewhere: [
        {
          login: "mona/lookout",
          stands: {
            says: done,
            since: new Date(at9).toISOString(),
            waits_for_you: true,
          },
        },
      ],
      agents: [{ stands: { says: "is waiting for hubot" } }],
    });
    // Once, on the first page; and the revoked where they're asked for.
    expect(await read({ after: "0001" })).not.toHaveProperty("elsewhere");
    await read({ revoked: true });
    const paths = w.repoCalls().map((c) => c.path);
    expect(paths.filter((p) => p.includes("&needing=all"))).toHaveLength(2);
    expect(paths.filter((p) => p.startsWith("/agents?")).at(-1)).toBe(
      "/agents?tree=1&limit=50",
    );
  });

  it("never says none to a token that isn't told: how an agent stands, what it said and its goal are left out, and it's told so", async () => {
    const asks = async (scopes: Record<string, "read">, tool: string) => {
      const w = fakeWorld({
        account: accountAnswer,
        reads: answerFor,
        tenant: (s) => {
          const answer = tenantAnswer(s);
          if (s.path.startsWith("/statuses") && Object.keys(scopes).length < 2)
            return { status: 403, body: { type: "forbidden", message: "no" } };
          if (!s.path.startsWith("/feed/agents/now?")) return answer;
          const { agents, refused } =
            answer.body as Tenant.Feed.AgentsNowAnswer;
          // As its home answers a token that reads no words (listing.test.ts), whether or not there's a goal.
          return {
            status: 200,
            body: {
              agents: agents.map((a) => ({ ...a, said: null, goal: null })),
              refused,
            } satisfies Tenant.Feed.AgentsNowAnswer,
          };
        },
      });
      Object.assign(w.accounts.person, {
        principal: {
          ...w.accounts.person.principal,
          credential: { kind: "token", id: "t-few", expiresAt: null },
          token: {
            id: "t-few",
            scopes: { metadata: "read", ...scopes },
            repos: "all",
            refs: null,
            paths: null,
            expiresAt: null,
            agentsOrg: null,
          },
        },
      });
      return at(
        (
          await callTool(
            w,
            w.accounts.person.token,
            tool,
            tool === "agent" ? { agent: "scout" } : {},
          )
        ).body,
        "result",
        "structuredContent",
      );
    };
    for (const scopes of [{ contents: "read" }, { issues: "read" }] as const) {
      const all = await asks(scopes, "agents");
      expect(at(all, "says")).toMatch(/^Your token doesn't read what agents/);
      const row = at(all, "agents", 0);
      expect(row).toMatchObject({
        login: "mona/scout",
        last_active_at: "2026-12-16T08:30:00.000Z",
      });
      for (const kept of ["stands", "said", "goal"])
        expect(row).not.toHaveProperty(kept);
      const one = await asks(scopes, "agent");
      expect(one).toMatchObject({ agent: "mona/scout" });
      expect(one).not.toHaveProperty("stands");
      expect(one).not.toHaveProperty("said");
    }
    // With both it's told, so null does say none.
    const both = { issues: "read", pull_requests: "read" } as const;
    expect(at(await asks(both, "agents"), "agents", 0, "goal")).toBeNull();
  });

  it("agent still says how it stands when what it said and its pull requests can't be read", async () => {
    const no = { status: 503, body: { type: "unavailable", message: "no" } };
    const w = fakeWorld({
      account: accountAnswer,
      tenant: (s) => (s.path.startsWith("/statuses") ? no : tenantAnswer(s)),
      reads: (s) => (s.path.startsWith("/reads/reviews") ? no : answerFor(s)),
    });
    const r = await callTool(w, w.accounts.person.token, "agent", {
      agent: "scout",
    });
    expect(at(r.body, "result", "isError")).toBeUndefined();
    const answer = at(r.body, "result", "structuredContent");
    expect(answer).toMatchObject({ agent: "mona/scout" });
    // Left out, not empty: none read isn't none.
    expect(answer).not.toHaveProperty("said");
    expect(answer).not.toHaveProperty("pull_requests");
  });

  it("agent says whom it waits for, since when and where it asked, by its own word, and not at work", async () => {
    const waits = async (
      ask: Partial<Session.RestOn>,
      activity: "idle" | "working" = "idle",
      found: Reads.ReadableAnswer["found"] = [
        { asked: "mona/kiosk", repo: KIOSK },
      ],
      scopes: Readonly<Record<string, "read">> | null = null,
    ): Promise<{ waiting: unknown; words: string }> => {
      const w = fakeWorld({
        tenant: tenantAnswer,
        account: (s) => {
          if (s.path === "/goal")
            return {
              status: 200,
              body: {
                ...goalAnswer(s),
                rest: {
                  as: "waiting",
                  on: ["message"],
                  what: [
                    {
                      on: "message",
                      account: 101,
                      repoId: null,
                      thing: null,
                      ...ask,
                    },
                  ],
                  personOnly: true,
                  at: Date.UTC(2026, 11, 3),
                  wakeAt: null,
                  lookAt: null,
                },
              } satisfies Goal.Read,
            };
          if (s.path.startsWith("/session/list"))
            return {
              status: 200,
              body: {
                sessions: [
                  {
                    ...SCOUT_SESSION,
                    usage: {
                      activity,
                      activitySince: 0,
                      activityAt: 0,
                      waits: null,
                      started: null,
                      wakeAt: null,
                      models: [],
                    },
                    renewedBy: null,
                  },
                ],
                next: null,
                chosen: { model: null, effort: null },
                yourLogin: false,
                begun: true,
                afresh: false,
                timer: null,
                tasks: null,
                waitsToStart: null,
                ownersTold: false,
                window: null,
                waitsOn: null,
                held: null,
                lost: null,
                offline: null,
              } satisfies Session.List,
            };
          return accountAnswer(s);
        },
        reads: (s) =>
          s.path === "/reads/readable"
            ? {
                status: 200,
                body: { ...ALL_READ, found } satisfies Reads.ReadableAnswer,
              }
            : answerFor(s),
      });
      if (scopes !== null)
        Object.assign(w.accounts.person, {
          principal: {
            ...w.accounts.person.principal,
            credential: { kind: "token", id: "t-few", expiresAt: null },
            token: {
              id: "t-few",
              scopes: { metadata: "read", ...scopes },
              repos: "all",
              refs: null,
              paths: null,
              expiresAt: null,
              agentsOrg: null,
            },
          },
        });
      const r = await callTool(w, w.accounts.person.token, "agent", {
        agent: "scout",
      });
      return {
        waiting: at(r.body, "result", "structuredContent", "waiting_for"),
        words: String(at(r.body, "result", "content", 0, "text")),
      };
    };
    const mine = await waits({ asks: true });
    expect(mine.waiting).toEqual({
      who: "mona",
      since: "2026-12-03T00:00:00.000Z",
      on: "message",
      url: expect.stringMatching(/\/agents\/mona\/scout$/) as unknown,
    });
    expect(mine.words).toContain("It's waiting for your answer, and asked ");
    // Somebody else, on an issue: its page, where the caller reads the repository.
    const theirs = {
      asks: true,
      account: 102,
      on: "mention",
      repoId: 501,
      thing: "issue/12",
    } as const;
    const other = await waits(theirs);
    expect(other.waiting).toMatchObject({
      who: "hubot",
      on: "mention",
      url: expect.stringMatching(/\/mona\/kiosk\/issues\/12$/) as unknown,
    });
    expect(other.words).toContain(
      "It's waiting for hubot's answer, and asked ",
    );
    expect((await waits(theirs, "idle", [])).waiting).toMatchObject({
      who: "hubot",
      url: null,
    });
    // A token that reads the repository, and not the kind of thing it asked on, can't open that page.
    const reads = { contents: "read" } as const;
    const pull = { ...theirs, thing: "pull/7" } as const;
    const issues = { ...reads, issues: "read" } as const;
    const pulls = { ...reads, pull_requests: "read" } as const;
    for (const [ask, scopes, url] of [
      [theirs, reads, null],
      [theirs, pulls, null],
      [theirs, issues, /\/mona\/kiosk\/issues\/12$/],
      [pull, issues, null],
      [pull, pulls, /\/mona\/kiosk\/pull\/7$/],
    ] as const)
      expect(
        (await waits(ask, "idle", undefined, scopes)).waiting,
      ).toMatchObject({
        who: "hubot",
        url: url === null ? null : (expect.stringMatching(url) as unknown),
      });
    // It wrote and didn't say it was asking.
    expect((await waits({})).waiting).toBeNull();
    // It asked and works on: both are said.
    const meanwhile = await waits({ asks: true }, "working");
    expect(meanwhile.waiting).toMatchObject({ who: "mona", on: "message" });
    expect(meanwhile.words).toMatch(
      /is working\. .*It has a question for you, asked .*, and goes on meanwhile\./,
    );
  });

  it("agent says what the caller wrote that couldn't start it, and why, until it starts (githost#1117)", async () => {
    const said = async (unstarted?: Session.Unstarted) => {
      const w = fakeWorld({
        tenant: tenantAnswer,
        reads: answerFor,
        account: (s) =>
          s.path.startsWith("/session/list")
            ? {
                status: 200,
                body: {
                  sessions: [],
                  next: null,
                  chosen: { model: null, effort: null },
                  yourLogin: false,
                  begun: true,
                  afresh: false,
                  timer: null,
                  tasks: null,
                  waitsToStart: null,
                  ownersTold: false,
                  window: null,
                  waitsOn: null,
                  held: null,
                  lost: null,
                  offline: null,
                  ...(unstarted === undefined ? {} : { unstarted }),
                } satisfies Session.List,
              }
            : accountAnswer(s),
      });
      const r = await callTool(w, w.accounts.person.token, "agent", {
        agent: "scout",
      });
      return {
        notStarted: at(r.body, "result", "structuredContent", "not_started"),
        words: String(at(r.body, "result", "content", 0, "text")),
      };
    };
    const why =
      "mona/scout didn't start again: mona/scout has nothing left of its $1.00 budget: fund it first";
    const spent = await said({
      at: Date.UTC(2026, 11, 3),
      said: why,
      waits: "budget",
    });
    expect(spent.notStarted).toEqual({
      at: "2026-12-03T00:00:00.000Z",
      why,
      waits_for: "budget",
    });
    expect(spent.words).toMatch(
      /What you wrote or assigned [^:]* couldn't start it: it has nothing left of its \$1\.00 budget: fund it first\. It starts by itself on that once it's funded\./,
    );
    // An assignment's names its issue; anything worded otherwise is said whole.
    const words = async (line: string): Promise<string> =>
      (await said({ at: Date.UTC(2026, 11, 3), said: line })).words;
    expect(
      await words("mona/scout wasn't started on mona/kiosk#4: it was stopped."),
    ).toContain("couldn't start it: it was stopped.");
    expect(await words("mona/scout can't run yet: no computer")).toContain(
      "couldn't start it: it can't run yet: no computer.",
    );
    // A token that doesn't read why still hears that it didn't start.
    const narrow = await said({ at: Date.UTC(2026, 11, 3), said: null });
    expect(narrow.notStarted).toEqual({
      at: "2026-12-03T00:00:00.000Z",
      why: null,
      withheld: true,
      waits_for: null,
    });
    expect(narrow.words).toContain(
      "couldn't start it, for a reason your token doesn't read.",
    );
    const none = await said();
    expect(none.notStarted).toBeNull();
    expect(none.words).not.toContain("couldn't start it");
  });

  it("agent says asleep wakes on a message only where it does", async () => {
    const said = async (sleep: Partial<Session.View>): Promise<string> => {
      const w = fakeWorld({
        tenant: tenantAnswer,
        reads: answerFor,
        account: (s) =>
          s.path.startsWith("/session/list")
            ? {
                status: 200,
                body: {
                  sessions: [
                    {
                      ...SCOUT_SESSION,
                      state: "asleep",
                      ...sleep,
                      usage: null,
                      renewedBy: null,
                    },
                  ],
                  next: null,
                  chosen: { model: null, effort: null },
                  yourLogin: false,
                  begun: true,
                  afresh: false,
                  timer: null,
                  tasks: null,
                  waitsToStart: null,
                  ownersTold: false,
                  window: null,
                  waitsOn: null,
                  held: null,
                  lost: null,
                  offline: null,
                } satisfies Session.List,
              }
            : accountAnswer(s),
      });
      const r = await callTool(w, w.accounts.person.token, "agent", {
        agent: "scout",
      });
      return (
        String(at(r.body, "result", "content", 0, "text")).split("\n")[0] ?? ""
      );
    };
    expect(await said({})).toMatch(
      /^scout is asleep, and wakes when someone writes to it\./,
    );
    expect(
      await said({ wakeRefused: "Its budget is spent.", stopCause: "budget" }),
    ).toMatch(
      /^scout is asleep, and writing to it won't wake it until it's funded: its budget is spent\./,
    );
    // A message is enough by itself for one that never answered, and not where something is wrong first (githost#464).
    expect(
      await said({
        wakeRefused: "It hasn't answered since it was last started.",
        stopCause: "unanswered",
      }),
    ).toMatch(
      /^scout is asleep, and wakes when someone writes to it: it hasn't answered since it was last started\./,
    );
    expect(
      await said({
        wakeRefused: "There's no secret for its model.",
        stopCause: "no-key",
      }),
    ).toMatch(
      /^scout is asleep: there's no secret for its model\. Once that's put right, writing to it wakes it\./,
    );
    expect(
      await said({
        wakeRefused: "githost couldn't read its secrets.",
        stopCause: "secrets-unread",
        wakeAgainAt: Date.now() + 60_000,
      }),
    ).toMatch(
      /^scout is asleep, and githost tries again by itself to wake it: githost couldn't read its secrets\./,
    );
    expect(await said({ waitsUntil: Date.now() + 60_000 })).toMatch(
      /^scout is asleep until its Claude limit resets, and nothing wakes it before then\./,
    );
  });

  it("agent says what a start held on its person waits for, and where only to them (program#474)", async () => {
    const said = async (
      held: Session.ListHeld,
    ): Promise<{ text: string; held: unknown }> => {
      const w = fakeWorld({
        tenant: tenantAnswer,
        reads: answerFor,
        account: (s) =>
          s.path.startsWith("/session/list")
            ? {
                status: 200,
                body: {
                  sessions: [
                    {
                      ...SCOUT_SESSION,
                      state: "starting",
                      usage: null,
                      renewedBy: null,
                    },
                  ],
                  next: null,
                  chosen: { model: null, effort: null },
                  yourLogin: false,
                  begun: true,
                  afresh: false,
                  timer: null,
                  tasks: null,
                  waitsToStart: null,
                  ownersTold: false,
                  window: null,
                  waitsOn: null,
                  held,
                  lost: null,
                  offline: null,
                } satisfies Session.List,
              }
            : accountAnswer(s),
      });
      const r = await callTool(w, w.accounts.person.token, "agent", {
        agent: "scout",
      });
      return {
        text: String(at(r.body, "result", "content", 0, "text")),
        held: at(r.body, "result", "structuredContent", "held"),
      };
    };
    const machine = { name: "garden-x1", displayName: "garden" };
    const since = 1_700_000_000_000;
    const yours = await said({
      person: 101,
      on: "codespace",
      reason: "sign-in",
      machine,
      since,
    });
    expect(yours.text).toContain(
      "It hasn't started: nobody is signed in to Claude in your codespace garden, or that sign-in has stopped working. It starts once you sign in there.",
    );
    expect(yours.text).toMatch(
      /terminal is on its page: \S+\/codespaces\/garden-x1/,
    );
    expect(yours.held).toEqual({
      person: "mona",
      on: "codespace",
      reason: "sign-in",
      machine: "garden",
      since: new Date(since).toISOString(),
    });
    const standing = await said({
      person: 101,
      on: "codespace",
      reason: "runner",
      machine,
      since,
    });
    expect(standing.text).toContain(
      "githost-runner isn't standing by in your codespace garden.",
    );
    // Asleep at a limit: what has to change first, and not what it needs once it's up.
    const limited = await said({
      person: 101,
      on: "codespace",
      reason: "limit",
      machine,
      since,
    });
    expect(limited.text).toContain(
      "It hasn't started: codespace garden can't start, since your cloud machines have reached a limit for the month. It can once that's raised or the month turns.",
    );
    // Stopped with it in the middle of something: what lets it go on.
    const stopped = await said({
      person: 101,
      on: "codespace",
      reason: "stopped",
      machine,
      since,
    });
    expect(stopped.text).toContain(
      "You stopped codespace garden, so what it was to do there waits. Starting the codespace leaves it waiting: it goes on when you let it from the codespaces page, or write to it.",
    );
    // Shut: why, and what opens it, or that nothing they press does (githost#851).
    const shut = { person: 101, on: "codespace", machine, since } as const;
    expect((await said({ ...shut, reason: "access-ended" })).text).toMatch(
      /can't start in codespace garden: your access to that codespace's repository ended/,
    );
    expect((await said({ ...shut, reason: "locked" })).text).toMatch(
      /waiting for you to put codespace garden back.+\/codespaces/,
    );
    // Someone else's codespace: whose, and not which.
    const theirs = await said({
      person: 102,
      on: "codespace",
      reason: "sign-in",
      machine: null,
      since,
    });
    expect(theirs.text).not.toContain("garden");
    expect(theirs.text).toMatch(
      /It hasn't started: nobody is signed in to Claude .+ signs in there/,
    );
  });

  it("agent finds the report by name, reads its newest sessions and names who started them", async () => {
    const w = fakeWorld({
      tenant: tenantAnswer,
      reads: answerFor,
      account: accountAnswer,
    });
    const r = await callTool(w, w.accounts.person.token, "agent", {
      agent: "scout",
    });
    expect(at(r.body, "result", "structuredContent")).toMatchObject({
      agent: "mona/scout",
      state: "running",
      session: SCOUT_SESSION.id,
      sessions: [
        { id: SCOUT_SESSION.id, started_by: "mona", goal_set_by: "mona" },
      ],
    });
    // Whether it may start agents, and on what.
    expect(at(r.body, "result", "structuredContent")).toMatchObject({
      may_start: true,
      models: null,
      max_effort: "high",
    });
    const list = w
      .repoCalls()
      .find((c) => c.to === "account" && c.path.startsWith("/session/list"));
    expect(list?.name).toBe("a" + String(SCOUT));
    expect(list?.path).toBe("/session/list?limit=5");

    // One the caller may not read leaves that out, and answers the rest.
    const hidden = fakeWorld({
      tenant: tenantAnswer,
      reads: answerFor,
      account: (s) =>
        s.path === "/starts"
          ? { status: 403, body: { type: "forbidden", message: "no" } }
          : accountAnswer(s),
    });
    const shown = at(
      (
        await callTool(hidden, hidden.accounts.person.token, "agent", {
          agent: "scout",
        })
      ).body,
      "result",
      "structuredContent",
    );
    expect(shown).toMatchObject({ agent: "mona/scout", state: "running" });
    expect(shown).not.toHaveProperty("may_start");

    const none = fakeWorld({
      tenant: tenantAnswer,
      reads: answerFor,
      account: accountAnswer,
    });
    const missing = await callTool(none, none.accounts.person.token, "agent", {
      agent: "mona/nobody",
    });
    expect(at(missing.body, "result", "isError")).toBe(true);
    expect(none.repoCalls().filter((c) => c.to === "account")).toEqual([]);
  });

  it("a role that names a permission is said to be one, before anything is made, unless the program has that file (githost#1187)", async () => {
    const start = async (
      tool: "start_agent" | "renew_agent",
      role: string,
      files: readonly string[],
    ) => {
      const w = fakeWorld({
        account: accountAnswer,
        reads: (s) =>
          s.path === "/code/tree"
            ? {
                status: 200,
                body: {
                  ok: true,
                  value: {
                    entries: files.map((name) => ({
                      name,
                      path: "roles/" + name,
                      type: "blob",
                      mode: "100644",
                      oid: "a".repeat(40),
                      size: 1,
                    })),
                    truncated: false,
                  },
                },
              }
            : answerFor(s),
      });
      const r = await callTool(w, w.accounts.person.token, tool, {
        agent: "scout",
        role,
        program: "mona/kiosk",
        message: "go",
      });
      return {
        refused: at(r.body, "result", "isError") === true,
        said: JSON.stringify(r.body),
        started: w.repoCalls().some((c) => c.path === "/session"),
        looked: w.repoCalls().some((c) => c.path === "/code/tree"),
      };
    };
    for (const tool of ["start_agent", "renew_agent"] as const) {
      const meant = await start(tool, "write", ["worker.md"]);
      expect(meant).toMatchObject({ refused: true, started: false });
      expect(meant.said).toMatch(/no roles\/write\.md/);
      expect(meant.said).toMatch(/set_access/);
      expect(await start(tool, "maintain", ["maintain.md"])).toMatchObject({
        refused: false,
        started: true,
      });
      // Any other name costs no read: a file that isn't there is the start's to say.
      expect(await start(tool, "worker", [])).toMatchObject({
        started: true,
        looked: false,
      });
    }
  });

  it("start_agent resumes unless fresh; renew_agent renews; set_goal needs a goal", async () => {
    const w = fakeWorld({ account: accountAnswer });
    const token = w.accounts.person.token;
    await callTool(w, token, "start_agent", {
      agent: "scout",
      goal: { repo: "mona/kiosk", number: 7 },
      role: "worker",
      repos: ["mona/kiosk", "mona/tools"],
    });
    await callTool(w, token, "start_agent", { agent: "scout", fresh: true });
    await callTool(w, token, "renew_agent", {
      agent: "scout",
      message: "again",
      model: null,
      effort: "high",
    });
    const starts = w
      .repoCalls()
      .filter((c) => c.path === "/session" && c.method === "POST")
      .map((c) => c.body);
    expect(starts).toEqual([
      {
        runner: null,
        goal: { repo: "mona/kiosk", number: 7 },
        message: null,
        role: { program: "mona/kiosk", role: "worker" },
        repos: ["mona/kiosk", "mona/tools"],
        fresh: false,
        resume: true,
      },
      {
        runner: null,
        goal: null,
        message: null,
        fresh: false,
        resume: false,
      },
      {
        runner: null,
        goal: null,
        message: "again",
        fresh: true,
        resume: false,
        model: null,
        effort: "high",
      },
    ]);
    const noGoal = await callTool(w, token, "set_goal", { agent: "scout" });
    expect(at(noGoal.body, "result", "isError")).toBe(true);
    const badGoal = await callTool(w, token, "set_goal", {
      agent: "scout",
      goal: { repo: "kiosk", number: 7 },
    });
    expect(at(badGoal.body, "result", "isError")).toBe(true);
    expect(w.repoCalls().filter((c) => c.path === "/goal")).toEqual([]);
  });

  it("set_goal sets the agent's own goal, its words, brief and issue; a brief needs a goal", async () => {
    const w = fakeWorld({ account: accountAnswer });
    const { token } = w.accounts.person;
    const set = await callTool(w, token, "set_goal", {
      agent: "scout",
      goal: { repo: "mona/kiosk", number: 7, text: "Tills open by email" },
      message: "Keep the old link working.",
    });
    expect(at(set.body, "result", "structuredContent")).toMatchObject({
      agent: "mona/scout",
      goal: { sentence: "Tills open by email", state: "working", version: 2 },
      hears: "at-start",
    });
    expect(at(set.body, "result", "content", 0, "text")).toMatch(
      /^Goal set\. It isn't running, so nothing has begun: .*`start_agent`/,
    );
    await callTool(w, token, "set_goal", { agent: "scout", goal: null });
    const alone = await callTool(w, token, "set_goal", {
      agent: "scout",
      goal: null,
      message: "Stop there.",
    });
    expect(at(alone.body, "result", "isError")).toBe(true);
    expect(
      w
        .repoCalls()
        .filter((c) => c.path === "/goal")
        .map((c) => [c.method, c.body]),
    ).toEqual([
      [
        "PUT",
        {
          goal: {
            sentence: "Tills open by email",
            body: "Keep the old link working.",
            issue: { repository: "mona/kiosk", number: 7 },
          },
        },
      ],
      ["PUT", { goal: null }],
    ]);
  });

  it("goal_done claims the caller's own goal, and answer_goal answers a report's", async () => {
    const w = fakeWorld({ account: accountAnswer });
    const evidence = [{ kind: "pull_request", ref: "mona/kiosk#8" }];
    const said = await callTool(w, w.accounts.agent.token, "goal_done", {
      evidence,
      version: 2,
    });
    expect(at(said.body, "result", "structuredContent")).toMatchObject({
      goal: { state: "says_done" },
    });
    const { token } = w.accounts.person;
    const person = await callTool(w, token, "goal_done", { evidence });
    expect(at(person.body, "result", "isError")).toBe(true);
    const bad = await callTool(w, token, "answer_goal", {
      agent: "scout",
      answer: "maybe",
      reason: "Hm.",
    });
    expect(at(bad.body, "result", "isError")).toBe(true);
    const done = await callTool(w, token, "answer_goal", {
      agent: "scout",
      answer: "done",
      reason: "I signed up with it.",
    });
    expect(at(done.body, "result", "structuredContent")).toEqual({
      says: "Done. scout has been told, and has no goal now.",
      agent: "mona/scout",
      answer: "done",
      goal: null,
    });
    expect(
      w
        .repoCalls()
        .filter((c) => c.path.startsWith("/goal"))
        .map((c) => [c.path, c.body]),
    ).toEqual([
      ["/goal/claim", { evidence, version: 2 }],
      ["/goal/calls", { verdict: "done", reason: "I signed up with it." }],
    ]);
  });

  it("goal_done names whoever waits for the caller to answer the same, and is said whether or not that can be read (githost#1118)", async () => {
    const said = async (answer: Answer) => {
      const w = fakeWorld({
        account: accountAnswer,
        tenant: (s) => (s.path === "/waiting/answers" ? answer : NO_CONTENT),
      });
      const done = await callTool(w, w.accounts.agent.token, "goal_done", {
        evidence: [],
      });
      expect(at(done.body, "result", "isError")).not.toBe(true);
      // Its data follows on the next line.
      return String(at(done.body, "result", "content", 0, "text")).split(
        "\n",
      )[0];
    };
    // This caller's login has no owner before a slash, so it stands for its own.
    const plain =
      "Said. Whoever set it hears so, and their answer reaches you.";
    const waiting = (...claimed: string[]) =>
      said({ status: 200, body: { claimed } });
    expect(await waiting()).toBe(plain);
    expect(await waiting("tides")).toBe(
      "First, answer mona-bot/tides: it says the goal you gave it is done, and it waits for you, since you set that goal. Give `answer_goal` with `done`, or `not_yet` and what's missing. " +
        plain,
    );
    expect(await waiting("tides", "ferry")).toBe(
      "First, answer mona-bot/tides and mona-bot/ferry: each says the goal you gave it is done, and waits for you, since you set that goal. Give each `answer_goal` with `done`, or `not_yet` and what's missing. " +
        plain,
    );
    expect(await said({ status: 500, body: null })).toBe(plain);
  });

  it("goal_done leaves out the last commit of the pull request it gives, and no other (githost#1090)", async () => {
    const pull = { kind: "pull_request", ref: "mona/kiosk#7" };
    const commit = (ref: string) => ({ kind: "commit", ref });
    const head = HEAD.slice(0, 7);
    const claimed = async (
      evidence: readonly object[],
      w = fakeWorld({ account: accountAnswer, repo: repoAnswer }),
    ) => {
      await callTool(w, w.accounts.agent.token, "goal_done", { evidence });
      const calls = w.repoCalls();
      return {
        evidence: at(
          calls.find((c) => c.path === "/goal/claim")?.body,
          "evidence",
        ),
        reads: calls.filter((c) => c.path === "/pulls/7").length,
      };
    };
    // Its last commit, however it's named, and one read however many there are.
    const page = "http://localhost:7800/mona/kiosk/commit/" + HEAD;
    expect(
      await claimed([
        commit("Mona/Kiosk@" + head.toUpperCase()),
        pull,
        commit(page),
      ]),
    ).toEqual({ evidence: [pull], reads: 1 });
    // Work of its own beside it stays, so merging doesn't answer for that.
    const other = commit("mona/kiosk@6e998f1");
    expect(await claimed([pull, commit("mona/kiosk@" + head), other])).toEqual({
      evidence: [pull, other],
      reads: 1,
    });
    // Nothing to read for: another repository's, a comment on its page, no pull request, or two.
    for (const evidence of [
      [pull, commit("mona/other@" + head)],
      [pull, commit(page + "#comment-1")],
      [commit("mona/kiosk@" + head)],
      [
        pull,
        { kind: "pull_request", ref: "mona/kiosk#8" },
        commit("mona/kiosk@" + head),
      ],
    ])
      expect(await claimed(evidence)).toEqual({ evidence, reads: 0 });
    // One that can't be read: it's said all the same, with everything given.
    const both = [pull, commit("mona/kiosk@" + head)];
    const gone = fakeWorld({
      account: accountAnswer,
      repo: () => ({ status: 404, body: { message: "Not Found" } }),
    });
    expect(await claimed(both, gone)).toEqual({ evidence: both, reads: 1 });
    // Merged, the commit its merge made is left out too: on 73 an agent gave it (githost#1118).
    const mergeOid = "c".repeat(40);
    const merged = fakeWorld({
      account: accountAnswer,
      repo: (s) =>
        s.path === "/pulls/7"
          ? {
              status: 200,
              body: {
                ...PULL,
                merged: {
                  at: 1,
                  by: { accountId: 101, ownerId: 101 },
                  oid: mergeOid,
                  method: "merge",
                },
              },
            }
          : repoAnswer(s),
    });
    expect(
      await claimed(
        [pull, commit("mona/kiosk@" + mergeOid.slice(0, 7)), other],
        merged,
      ),
    ).toEqual({ evidence: [pull, other], reads: 1 });
  });

  it("a tool called without an argument it requires is told which (githost#1118)", async () => {
    const w = fakeWorld({ account: accountAnswer, repo: repoAnswer });
    const r = await callTool(w, w.accounts.agent.token, "goal_done", {});
    expect(at(r.body, "result", "isError")).toBe(true);
    expect(String(at(r.body, "result", "content", 0, "text"))).toMatch(
      /^missing argument evidence: /,
    );
    expect(w.repoCalls().some((c) => c.path === "/goal/claim")).toBe(false);
  });

  const WORKER: Agents.Created = {
    agent: {
      accountId: 2 ** 40 + 9,
      ownerId: 101,
      name: "worker",
      login: "mona/worker",
      revoked: false,
    },
    chain: [SCOUT, 101],
    token: {
      token: "gha_first",
      view: CREDENTIAL_FIXTURES.makeAFineGrainedToken.answer.view,
    },
    notGiven: [],
  };
  /** What auth and repo answer as an agent makes `worker`: `created` is auth's answer. */
  const making = (
    created: Answer = {
      status: 201,
      body: WORKER,
    },
    started?: Answer,
    tenant?: () => Answer,
  ) =>
    fakeWorld({
      ...(tenant === undefined ? {} : { tenant }),
      reads: (s) => ({
        status: 200,
        body: {
          ...ALL_READ,
          found:
            at(s.body, "names", 0, "name") === "kiosk"
              ? [{ asked: "mona/kiosk", repo: KIOSK }]
              : [],
        } satisfies Reads.ReadableAnswer,
      }),
      account: (s) =>
        s.path === "/agents" && s.method === "POST"
          ? created
          : s.path === "/session" && started !== undefined
            ? started
            : accountAnswer(s),
    });
  const NEW = {
    repositories: ["mona/kiosk"],
    role: "triage",
    budget_usd: 4,
  };

  it("a person's connection says, before they send, who else reads what they send an agent", async () => {
    const w = fakeWorld();
    const r = await rpc(w, {
      token: w.accounts.connector.token,
      method: "tools/list",
    });
    const tools: unknown = at(r.body, "result", "tools");
    const send: unknown = Array.isArray(tools)
      ? tools.find((t: unknown) => at(t, "name") === "send")
      : undefined;
    const said = String(at(send, "description"));
    expect(said).toContain("It isn't private");
    expect(said).not.toContain("Private to you");
  });

  it("start_agent with `new` makes the agent at its maker's owner, then starts it, in its bound", async () => {
    const w = making();
    const r = await callTool(w, w.accounts.agent.token, "start_agent", {
      agent: "worker",
      new: { ...NEW, name: "The worker", secrets: ["DEPLOY_TOKEN"] },
      message: "go",
    });
    expect(at(r.body, "result", "structuredContent")).toMatchObject({
      agent: "mona/worker",
      made: true,
      state: "running",
    });
    // Its first token isn't the maker's to see: the session has its own.
    expect(JSON.stringify(r.body)).not.toContain("gha_first");
    const calls = w.repoCalls();
    expect(calls.map((c) => [c.to, c.name, c.method, c.path])).toEqual([
      ["reads", "", "POST", "/reads/readable"],
      ["account", "a101", "POST", "/agents"],
      ["account", "a" + String(2 ** 40 + 9), "POST", "/session"],
    ]);
    expect(calls[1]?.body).toEqual({
      name: "worker",
      displayName: "The worker",
      budget: 4_000_000,
      given: { role: "triage", repos: [501] },
      models: null,
      effort: null,
      mayStart: true,
      secrets: ["DEPLOY_TOKEN"],
      firstToken: false,
      // Where it's to start is checked before it's made (githost/program#492).
      start: { runner: null },
    });
    expect(
      await Promise.all(
        calls.map(
          async (c) =>
            (await claimAt(c, c.to === "reads" ? "repo" : "auth")).purpose,
        ),
      ),
    ).toEqual(["reads", "agents", "session"]);
  });

  it("start_agent with `new: {}` asks for no roles, so it gets its maker's", async () => {
    const w = making();
    await callTool(w, w.accounts.agent.token, "start_agent", {
      agent: "worker",
      new: { may_start: false },
    });
    expect(w.repoCalls().map((c) => c.path)).toEqual(["/agents", "/session"]);
    expect(w.repoCalls()[0]?.body).toMatchObject({
      given: null,
      budget: null,
      mayStart: false,
    });
  });

  it("set_access sets a role and what it may start in one call, and takes a role away", async () => {
    const w = fakeWorld({
      account: accountAnswer,
      tenant: () => ({ status: 200, body: {} }),
    });
    const set = async (args: object) =>
      (
        await callTool(w, w.accounts.agent.token, "set_access", {
          agent: "mona/scout",
          ...args,
        })
      ).body;
    const both = await set({
      repository: "mona/kiosk",
      role: "triage",
      may_start: false,
    });
    expect(at(both, "result", "structuredContent")).toMatchObject({
      agent: "mona/scout",
      repository: "mona/kiosk",
      role: "triage",
      may_start: false,
    });
    await set({ repository: "mona/kiosk", role: null });
    const id = String(SCOUT);
    expect(
      w
        .repoCalls()
        .filter((c) => c.to === "account" || c.to === "tenant")
        .map((c) => [c.to, c.method, c.path, c.body]),
    ).toEqual([
      ["tenant", "PUT", "/reach/access/501/" + id, { role: "triage" }],
      ["account", "PUT", "/starts", { mayStart: false }],
      ["tenant", "DELETE", "/reach/access/501/" + id, null],
    ]);
    const calls = w.repoCalls().length;
    for (const wrong of [
      {},
      { role: "read" },
      { repository: "mona/kiosk" },
      { repository: "kiosk", role: "read" },
      { repository: "mona/kiosk", role: "owner" },
      { models: "claude-sonnet-5-5" },
    ])
      expect(
        at(await set(wrong), "result", "isError"),
        JSON.stringify(wrong),
      ).toBe(true);
    expect(w.repoCalls().length).toBe(calls);
  });

  it("set_access takes a role on every repository away, and names who below lost theirs (#906)", async () => {
    let losing: unknown = {
      role: "admin",
      givenAt: 0,
      agents: [
        { accountId: 9, login: "mona/kid", role: "write", repositories: 1 },
      ],
      next: null,
      by: null,
      known: true,
    };
    const w = fakeWorld({
      tenant: (c) =>
        c.method === "DELETE"
          ? { status: 204, body: null }
          : { status: 200, body: losing },
    });
    const set = async (role: string | null) =>
      (
        await callTool(w, w.accounts.agent.token, "set_access", {
          agent: "mona/scout",
          repository: "all",
          role,
        })
      ).body;
    expect(at(await set(null), "result", "structuredContent")).toMatchObject({
      agent: "mona/scout",
      repository: "all",
      role: null,
      also_lost: [{ agent: "mona/kid", role: "write", repositories: 1 }],
      also_lost_more: false,
    });
    const path = "/reach/agents/" + String(SCOUT) + "/all";
    const asked = () =>
      w
        .repoCalls()
        .filter((c) => c.to === "tenant")
        .map((c) => [c.to, c.method, c.path]);
    const both = [
      ["tenant", "GET", path + "/losing"],
      ["tenant", "DELETE", path],
    ];
    expect(asked()).toEqual(both);
    // Giving it is a person's.
    expect(at(await set("write"), "result", "isError")).toBe(true);
    expect(asked()).toEqual(both);
    // None to take: nothing is asked to go.
    losing = {
      role: null,
      givenAt: null,
      agents: [],
      next: null,
      by: null,
      known: true,
    };
    expect(JSON.stringify(await set(null))).toContain("nothing changed");
    expect(asked()).toEqual([...both, both[0]]);
  });

  it("start_agent passes on why an agent wasn't made, names the repository, and starts nothing", async () => {
    const refusals: [string, string][] = [
      [
        "There's no repository 501 that you can see",
        "There's no repository mona/kiosk that you can see",
      ],
      ["mona/worker already exists", "leave out `new`"],
    ];
    for (const [said, told] of refusals) {
      const w = making({
        status: 422,
        body: { type: "invalid", message: said },
      });
      const r = await callTool(w, w.accounts.agent.token, "start_agent", {
        agent: "worker",
        new: NEW,
      });
      expect(at(r.body, "result", "isError")).toBe(true);
      expect(JSON.stringify(r.body)).toContain(told);
      expect(w.repoCalls().some((c) => c.path === "/session")).toBe(false);
    }
  });

  it("start_agent passes on keys the caller has before it starts, and says which it can't", async () => {
    const pass = async (answer: { status: number; body: unknown }) => {
      const w = making(undefined, undefined, () => answer);
      const r = await callTool(w, w.accounts.agent.token, "start_agent", {
        agent: "worker",
        new: {},
        keys: ["npm_token", "NPM_TOKEN", "SITE"],
      });
      return { r, calls: w.repoCalls() };
    };
    const id = String(2 ** 40 + 9);
    const good = await pass({ status: 204, body: null });
    expect(good.calls.map((c) => [c.name, c.method, c.path, c.body])).toEqual([
      expect.arrayContaining(["a101", "POST", "/agents"]),
      ...["NPM_TOKEN", "SITE"].map((name) => [
        "t101",
        "PUT",
        "/account-keys/passed/" + name + "/agents/" + id,
        { ownerId: 101, until: null, scope: null },
      ]),
      expect.arrayContaining(["a" + id, "POST", "/session"]),
    ]);
    const claim = await claimAt(good.calls[1]!, "repo");
    expect(claim.purpose).toBe("keys");
    const bad = await pass({
      status: 403,
      body: { type: "not-yours-to-pass", message: "you may not pass it on" },
    });
    expect(at(bad.r.body, "result", "isError")).toBe(true);
    expect(at(bad.r.body, "result", "structuredContent")).toMatchObject({
      made: true,
      error: "it can't have your key NPM_TOKEN: you may not pass it on",
    });
    expect(bad.calls.some((c) => c.path === "/session")).toBe(false);
  });

  it("start_agent names the place a start went to, and what it waits for there", async () => {
    const said = async (more: object): Promise<string> => {
      const w = making(undefined, {
        status: 202,
        body: {
          id: "s1",
          state: "starting",
          runner: "be96bf6fa6684cd9",
          resumes: null,
          pending: ["job"],
          ...more,
        },
      });
      const r = await callTool(w, w.accounts.agent.token, "start_agent", {
        agent: "worker",
        new: NEW,
      });
      return String(at(r.body, "result", "content", 0, "text"));
    };
    const on = (kind: string, name: string | null) => ({
      on: { kind, name, others: [] },
    });
    expect(
      await said({ ...on("computer", "walk-050"), waits: "claude-missing" }),
    ).toContain(
      "worker is starting on walk-050, where Claude Code is missing, too old or won't start: the start waits",
    );
    expect(
      await said({ ...on("computer", "walk-050"), waits: "offline" }),
    ).toContain("is starting on walk-050, which is off: the start waits");
    expect(await said(on("githost", null))).toContain(
      "is starting in githost's own container and runs when",
    );
    // A start asked again may say only its runner.
    expect(await said({})).toContain(
      "is starting on runner be96bf6fa6684cd9 and runs when",
    );
  });

  it("start_agent says what an agent will run on, or that nobody chose (#1060)", async () => {
    const start = async (model: string | null, effort: string | null) => {
      const w = making(undefined, {
        status: 202,
        body: {
          id: "s1",
          state: "starting",
          runner: "be96bf6fa6684cd9",
          resumes: null,
          pending: ["job"],
          model,
          effort,
        },
      });
      const r = await callTool(w, w.accounts.agent.token, "start_agent", {
        agent: "worker",
        new: NEW,
        model,
        effort,
      });
      return {
        said: String(at(r.body, "result", "content", 0, "text")),
        held: at(r.body, "result", "structuredContent"),
      };
    };
    const unchosen = await start(null, null);
    expect(unchosen.said).toContain(
      "Nobody chose its model: it gets its role's, else its maker's, else " +
        DEFAULT_RUNS_ON.model +
        ".",
    );
    expect(unchosen.held).toMatchObject({ model: null, effort: null });
    const chosen = await start("claude-haiku-5-5", "low");
    expect(chosen.said).not.toContain("Nobody chose its model");
    expect(chosen.held).toMatchObject({
      model: "claude-haiku-5-5",
      effort: "low",
    });
  });

  it("start_agent says so when the agent was made but didn't start", async () => {
    const w = making(undefined, {
      status: 409,
      body: { type: "no-runner", message: "There's no runner" },
    });
    const r = await callTool(w, w.accounts.agent.token, "start_agent", {
      agent: "worker",
      new: NEW,
    });
    expect(at(r.body, "result", "isError")).toBe(true);
    expect(at(r.body, "result", "structuredContent")).toEqual({
      agent: "mona/worker",
      made: true,
      status: 409,
      error: "There's no runner",
    });
  });

  it("start_agent makes no call for a `new` that isn't one, or a name under another owner", async () => {
    const w = making();
    const token = w.accounts.person.token;
    for (const args of [
      { agent: "worker", new: { permissions: {} } },
      { agent: "worker", new: { ...NEW, budget_usd: 0 } },
      { agent: "worker", new: { ...NEW, role: "owner" } },
      { agent: "worker", new: { role: "admin" } },
      { agent: "worker", new: "all" },
      { agent: "hubot/worker", new: NEW },
    ]) {
      const r = await callTool(w, token, "start_agent", args);
      expect(at(r.body, "result", "isError"), JSON.stringify(args)).toBe(true);
    }
    expect(w.repoCalls()).toEqual([]);
  });

  it("an agent funds its report out of its own headroom, and hears what's left when it's short", async () => {
    const allot = (answer: Budget.Allotted) =>
      fakeWorld({
        account: (s) =>
          s.path.startsWith("/budget/children/")
            ? { status: 200, body: answer }
            : accountAnswer(s),
      });
    const w = allot({
      allotted: true,
      state: FIVE_DOLLARS,
      child: {
        state: { ...FIVE_DOLLARS, budget: 7_000_000 },
        resumed: true,
      },
    });
    const r = await callTool(w, w.accounts.agent.token, "fund", {
      agent: "mona/scout",
      amount_usd: 2,
    });
    expect(at(r.body, "result", "structuredContent")).toMatchObject({
      agent: "mona/scout",
      budget_usd: 7,
      resumed: true,
    });
    const call = w.repoCalls().find((c) => c.to === "account");
    expect([call?.name, call?.method, call?.path, call?.body]).toEqual([
      "a" + String(SCOUT),
      "PUT",
      "/budget/children/" + String(SCOUT),
      { amount: 2_000_000 },
    ]);
    const short = allot({ allotted: false, short: 1_500_000 });
    const no = await callTool(short, short.accounts.agent.token, "fund", {
      agent: "mona/scout",
      amount_usd: 2,
    });
    expect(at(no.body, "result", "isError")).toBe(true);
    expect(JSON.stringify(no.body)).toContain("$1.50");
    // It left and hasn't arrived: said as done, so nobody sends it twice (githost#858).
    const going = allot({ allotted: true, state: FIVE_DOLLARS, child: null });
    for (const [tool, amount] of [
      ["fund", { amount_usd: 2 }],
      ["set_budget", { budget_usd: 5, was_usd: 3 }],
    ] as const) {
      const sent = await callTool(going, going.accounts.agent.token, tool, {
        agent: "mona/scout",
        ...amount,
      });
      expect(at(sent.body, "result", "isError")).not.toBe(true);
      expect(at(sent.body, "result", "structuredContent")).toMatchObject({
        agent: "mona/scout",
        on_its_way_usd: 2,
      });
    }
  });

  it("retire_agent retires the report at its own Account, and names nobody it can't find", async () => {
    const w = fakeWorld({ account: accountAnswer });
    const token = w.accounts.person.token;
    const r = await callTool(w, token, "retire_agent", { agent: "scout" });
    expect(at(r.body, "result", "structuredContent")).toEqual({
      says: "Retired mona/scout: what it held moves to you, a page at a time.",
      agent: "mona/scout",
      retired: true,
    });
    expect(
      w
        .repoCalls()
        .filter((c) => c.to === "account")
        .map((c) => [c.method, c.path, c.body]),
    ).toEqual([["POST", "/retire", { reason: null }]]);
    // One retired already: the Account still decides who may ask, and the answer says it's done.
    const again = await callTool(w, token, "retire_agent", { agent: "ranger" });
    expect(at(again.body, "result", "structuredContent")).toEqual({
      says: "mona/ranger is already retired: nothing changed.",
      agent: "mona/ranger",
      retired: true,
      already: true,
    });
    expect(JSON.stringify(again.body)).toContain(
      "mona/ranger is already retired",
    );
    expect(w.repoCalls().filter((c) => c.to === "account")).toHaveLength(2);
    // Retired a moment ago, before the directory heard: the Account's answer says so all the same.
    const late = fakeWorld({
      account: (s) =>
        s.path === "/retire"
          ? { status: 202, body: { already: true } }
          : accountAnswer(s),
    });
    const quick = await callTool(
      late,
      late.accounts.person.token,
      "retire_agent",
      {
        agent: "scout",
      },
    );
    expect(at(quick.body, "result", "structuredContent")).toEqual({
      says: "mona/scout is already retired: nothing changed.",
      agent: "mona/scout",
      retired: true,
      already: true,
    });
    // To the tools that steer one, it's no longer there.
    const steered = await callTool(w, token, "set_goal", {
      agent: "ranger",
      goal: "Go on",
    });
    expect(at(steered.body, "result", "isError")).toBe(true);
    // But suspending one is refused by its Account, in the words that say what to do instead.
    const words = "This agent is retired, so there's nothing to stop.";
    const refuses = fakeWorld({
      account: () => ({
        status: 422,
        body: { type: "revoked", message: words },
      }),
    });
    const refused = await callTool(
      refuses,
      refuses.accounts.person.token,
      "suspend_agent",
      { agent: "ranger" },
    );
    expect(at(refused.body, "result", "isError")).toBe(true);
    expect(JSON.stringify(refused.body)).toContain(words);
    const none = fakeWorld({ account: accountAnswer });
    const missing = await callTool(none, token, "retire_agent", {
      agent: "mona/nobody",
    });
    expect(at(missing.body, "result", "isError")).toBe(true);
    expect(none.repoCalls().filter((c) => c.to === "account")).toEqual([]);
  });

  it("reassign hands the report on at the caller's own Account, and names nobody it can't find", async () => {
    const w = fakeWorld({ account: accountAnswer });
    const r = await callTool(w, w.accounts.agent.token, "reassign", {
      agent: "mona/scout",
      to: "mona/lookout",
    });
    expect(at(r.body, "result", "structuredContent")).toEqual({
      says: "mona/scout answers to mona/lookout now, its budget with it; it moves over in a moment.",
      agent: "mona/scout",
      to: "mona/lookout",
    });
    const calls = w.repoCalls();
    expect(calls.filter((c) => c.to === "directory")).toHaveLength(1);
    expect(
      calls
        .filter((c) => c.to === "account")
        .map((c) => [c.name, c.method, c.path, c.body]),
    ).toEqual([
      [
        "a" + String(AGENT.id),
        "POST",
        "/tree/children/" + String(SCOUT) + "/reassign",
        { to: SCOUT + 1 },
      ],
    ]);
    const none = fakeWorld({ account: accountAnswer });
    const missing = await callTool(none, w.accounts.agent.token, "reassign", {
      agent: "mona/scout",
      to: "mona/nobody",
    });
    expect(at(missing.body, "result", "isError")).toBe(true);
    expect(none.repoCalls().filter((c) => c.to === "account")).toEqual([]);
  });

  it("transcript reads the newest session as its page shows it, a call for each page, and what a subagent did", async () => {
    const w = fakeWorld({
      account: (s) =>
        s.path.startsWith("/transcripts/") && !s.path.includes("/subagents/")
          ? {
              status: 200,
              body: {
                from: 0,
                // As githost stores it: each line at the length it came in.
                text:
                  JSON.stringify({
                    type: "user",
                    message: { content: "How are the tides?" },
                  }) +
                  "      \n          \n" +
                  JSON.stringify({
                    type: "assistant",
                    message: { content: [{ type: "text", text: "High." }] },
                  }) +
                  "\n",
                next: null,
                before: null,
                final: false,
                pluginOld: false,
              } satisfies Session.TranscriptPage,
            }
          : accountAnswer(s),
    });
    const read = async (args: Record<string, unknown>) => {
      const from = w.repoCalls().length;
      const r = await callTool(w, w.accounts.person.token, "transcript", {
        agent: "scout",
        ...args,
      });
      return {
        out: at(r.body, "result", "structuredContent"),
        error: at(r.body, "result", "isError"),
        asked: w
          .repoCalls()
          .slice(from)
          .filter((c) => c.to === "account")
          .map((c) => c.path),
      };
    };
    const id = SCOUT_SESSION.id;
    const newest = await read({});
    expect(newest.out).toMatchObject({
      session: id,
      rows: [
        { place: 0, kind: "told", text: "How are the tides?" },
        { kind: "said", text: "High." },
      ],
      earlier: null,
      later: { more: false },
    });
    expect(newest.asked).toEqual([
      "/session/list?limit=1",
      "/transcripts/" + id + "?latest=1",
    ]);
    const found = await read({ session: id, find: "TIDES" });
    expect(found.out).toMatchObject({
      found: [{ place: 0, found: "How are the tides?" }],
    });
    expect((await read({ session: id, open: 0 })).asked).toEqual([
      "/transcripts/" + id + "?from=0",
      "/transcripts/" + id + "?before=0",
    ]);
    for (const wrong of [{ at: "yesterday" }, { before: 1, from: 2 }])
      expect((await read({ session: id, ...wrong })).error).toBe(true);
  });

  it("transcript with save answers the command that downloads it as the caller, never its text or a key (program#390)", async () => {
    const w = fakeWorld({ account: accountAnswer });
    const r = await callTool(w, w.accounts.person.token, "transcript", {
      agent: "scout",
      save: true,
    });
    const out = at(r.body, "result", "structuredContent");
    expect(out).toMatchObject({
      session: SCOUT_SESSION.id,
      file: SCOUT_SESSION.id + ".jsonl",
    });
    expect(String(at(out, "url"))).toMatch(
      new RegExp(
        "/api/v3/users/mona/scout/sessions/" +
          SCOUT_SESSION.id +
          "/transcript\\.jsonl$",
      ),
    );
    const command = String(at(out, "command"));
    expect(command).toContain(
      '"$t" | curl -sS -K - -o ' + SCOUT_SESSION.id + ".jsonl",
    );
    expect(command).not.toContain("key=");
    expect(command).not.toContain(w.accounts.person.token);
    expect(out).not.toHaveProperty("text");
    expect(out).not.toHaveProperty("expires_at");
    // Nothing is asked of auth for it: the download is checked when it's made.
    expect(
      w
        .repoCalls()
        .filter((c) => c.to === "account")
        .map((c) => c.path),
    ).toEqual(["/session/list?limit=1"]);
  });

  it("budget names the ledger's people; fund adds dollars as micro-dollars", async () => {
    const w = fakeWorld({ account: accountAnswer });
    const token = w.accounts.person.token;
    const b = await callTool(w, token, "budget", { agent: "scout" });
    expect(at(b.body, "result", "structuredContent")).toMatchObject({
      budget_usd: 5,
      spent_usd: 1,
      headroom_usd: 4,
      spends_from: "mona",
      ledger: [
        { kind: "fund", amount_usd: 5, by: "mona" },
        {
          kind: "spend",
          amount_usd: 1,
          session: "0123456789abcdef0123",
          uncached_input_tokens: 10,
          cached_input_tokens: 20,
          output_tokens: 30,
        },
      ],
    });
    const f = await callTool(w, token, "fund", {
      agent: "scout",
      amount_usd: 2.5,
    });
    expect(at(f.body, "result", "structuredContent")).toMatchObject({
      budget_usd: 7.5,
      resumed: true,
    });
    expect(w.repoCalls().find((c) => c.path === "/budget/fund")?.body).toEqual({
      amount: 2_500_000,
    });
    const zero = await callTool(w, token, "fund", {
      agent: "scout",
      amount_usd: 0,
    });
    expect(at(zero.body, "result", "isError")).toBe(true);
  });

  it("set_budget sets it from the number its setter saw, and says so when that changed", async () => {
    const w = fakeWorld({ account: accountAnswer });
    const token = w.accounts.person.token;
    const s = await callTool(w, token, "set_budget", {
      agent: "scout",
      budget_usd: 3,
      was_usd: 5,
    });
    expect(at(s.body, "result", "structuredContent")).toMatchObject({
      set: true,
      budget_usd: 3,
      back_usd: 1,
    });
    expect(
      w.repoCalls().find((c) => c.path === "/budget" && c.method === "PUT")
        ?.body,
    ).toEqual({ budget: 3_000_000, was: 5_000_000 });
    const none = await callTool(w, token, "set_budget", {
      agent: "scout",
      budget_usd: null,
      was_usd: 5,
    });
    expect(at(none.body, "result", "structuredContent")).toMatchObject({
      set: true,
      budget_usd: null,
    });
    expect(JSON.stringify(at(none.body, "result", "content"))).toContain(
      "has no budget of its own now",
    );
    const stale = await callTool(w, token, "set_budget", {
      agent: "scout",
      budget_usd: 3,
      was_usd: 4,
    });
    expect(at(stale.body, "result", "isError")).toBe(true);
    expect(at(stale.body, "result", "structuredContent")).toMatchObject({
      set: false,
      budget_usd: 5,
    });
  });
});

describe("send", () => {
  it("takes what it sends as message too, as starting an agent calls it, and refuses two different ones", async () => {
    const w = fakeWorld({ inbox: answerFor });
    const send = (words: Readonly<Record<string, string>>) =>
      callTool(w, w.accounts.agent.token, "send", { to: "hubot", ...words });
    await send({ message: "the build is green" });
    expect(
      w
        .repoCalls()
        .filter((s) => s.path === "/messages")
        .map((s) => at(s.body, "text")),
    ).toEqual(["the build is green"]);
    const two = await send({ message: "one", text: "two" });
    expect(at(two.body, "result", "isError")).toBe(true);
  });

  it("names a person's own agent when they write its name alone and no account has it, and sends nothing there", async () => {
    const w = fakeWorld({ inbox: answerFor });
    const r = await callTool(w, w.accounts.person.token, "send", {
      to: ["scout"],
      text: "the build is green",
    });
    // The one batch, and no Inbox called.
    expect(w.repoCalls().map((s) => [s.to, s.path])).toEqual([
      ["directory", "2"],
    ]);
    expect(at(r.body, "result", "structuredContent")).toEqual({
      sent: [],
      refused: [
        {
          to: "scout",
          status: 404,
          error: "no such account; your agent is mona/scout",
        },
      ],
    });
  });

  it("resolves people and owned agents in one batch, messages each Inbox, and names who refused", async () => {
    const w = fakeWorld({
      inbox: (s) =>
        s.name === "i102"
          ? {
              status: 403,
              body: { type: "forbidden", message: "not under your root" },
            }
          : answerFor(s),
    });
    const r = await callTool(w, w.accounts.agent.token, "send", {
      to: ["HUBOT", "mona/scout", "nobody"],
      text: "the build is green",
      asks: true,
    });
    expect(w.repoCalls().map((s) => [s.to, s.name, s.path])).toEqual([
      ["directory", "", "2"],
      ["inbox", "i102", "/messages"],
      ["inbox", "i" + String(SCOUT), "/messages"],
    ]);
    expect(w.repoCalls()[2]?.body).toEqual({
      text: "the build is green",
      repoId: null,
      asks: true,
      // One id for everybody it's sent to.
      sentId: String(at(w.repoCalls()[1]?.body, "sentId")),
    });
    expect(at(r.body, "result", "isError")).toBeUndefined();
    expect(at(r.body, "result", "structuredContent")).toEqual({
      says: "Not sent to HUBOT (not under your root), nobody (no such account); sent to mona/scout",
      sent: [{ to: "mona/scout", id: "m-i" + String(SCOUT) }],
      refused: [
        { to: "HUBOT", status: 403, error: "not under your root" },
        { to: "nobody", status: 404, error: "no such account" },
      ],
    });
    // Its account hears at once whom it asked (githost#157): not whoever refused, nor itself.
    expect(goalCalls(w)).toEqual([]);
    const asks = fakeWorld({ inbox: answerFor });
    const stands = await callTool(asks, asks.accounts.agent.token, "send", {
      to: ["mona", "mona/scout"],
      text: "Feet or meters?",
      asks: true,
    });
    expect(
      String(at(stands.body, "result", "structuredContent", "says")),
    ).toContain("Your question stands until they answer on githost");
    expect(goalCalls(asks)).toEqual([
      {
        path: "/goal/asked",
        body: {
          what: [
            {
              on: "message",
              account: PERSON.id,
              repoId: null,
              thing: "message/m-i101",
            },
          ],
          asks: true,
          at: expect.any(Number) as unknown,
        },
      },
    ]);
    // Left unmarked, a question to a person is said to leave their list (githost#157): not one to an agent.
    const saysOf = async (to: string, text: string): Promise<string> => {
      const plain = fakeWorld({ inbox: answerFor });
      const sent = await callTool(plain, plain.accounts.agent.token, "send", {
        to,
        text,
      });
      return String(at(sent.body, "result", "structuredContent", "says"));
    };
    expect(await saysOf("mona", "Feet or meters?")).toContain(
      "If their answer would change your work, ask it again",
    );
    expect(await saysOf("mona/scout", "Feet or meters?")).toBe(
      "sent to mona/scout",
    );
    expect(await saysOf("mona", "I used meters.")).toMatch(
      /^sent to mona\. If you only told them /,
    );
    // Taken back, the answer says so too (githost#886).
    const gone = fakeWorld({ inbox: answerFor });
    const back = await callTool(gone, gone.accounts.agent.token, "send", {
      to: "mona",
      text: "I found it: meters.",
      asks: false,
    });
    expect(goalCalls(gone)).toMatchObject([
      { path: "/goal/asked", body: { asks: false } },
    ]);
    expect(at(back.body, "result", "structuredContent", "says")).toBe(
      "sent to mona. Anything you had asked them here is taken back; if you still need the answer, ask again with asks: true",
    );
    // A retired agent's went to who stands in for it, and the answer says who.
    const passed = fakeWorld({
      inbox: () => ({
        status: 201,
        body: {
          messageId: "m-9",
          to: { id: 101, login: "mona" },
        } satisfies Inbox.MessageAnswer,
      }),
    });
    const on = await callTool(passed, passed.accounts.agent.token, "send", {
      to: "mona/scout",
      text: "hi",
    });
    expect(at(on.body, "result", "structuredContent", "sent")).toEqual([
      { to: "mona", id: "m-9", retired: "mona/scout" },
    ]);
    // Someone else's agent may not read it right away: the answer says so, for that recipient.
    const outside = fakeWorld({
      inbox: () => ({
        status: 201,
        body: {
          messageId: "m-7",
          uncertain: true,
        } satisfies Inbox.MessageAnswer,
      }),
    });
    const late = await callTool(outside, outside.accounts.agent.token, "send", {
      to: "mona/scout",
      text: "hi",
    });
    expect(at(late.body, "result", "structuredContent", "sent")).toEqual([
      { to: "mona/scout", id: "m-7", uncertain: true },
    ]);
    expect(JSON.stringify(at(late.body, "result", "content"))).toContain(
      "mona/scout may not read this right away",
    );
    const many = await callTool(w, w.accounts.agent.token, "send", {
      to: ["a", "b", "c", "d", "e", "f"],
      text: "hi",
    });
    expect(at(many.body, "result", "isError")).toBe(true);
  });

  it("names the recipient whose Inbox didn't answer, sends to the rest, and gives an id to send it again with", async () => {
    let silent = true;
    const w = fakeWorld({
      inbox: (s) =>
        silent && s.name === "i102"
          ? {
              status: 503,
              body: { type: "unavailable", message: "no answer" },
            }
          : s.name === "i" + String(SCOUT) && !silent
            ? {
                status: 201,
                body: {
                  messageId: "m-1",
                  sentBefore: { same: true },
                } satisfies Inbox.MessageAnswer,
              }
            : answerFor(s),
    });
    const send = async (more: Readonly<Record<string, unknown>> = {}) =>
      await callTool(w, w.accounts.agent.token, "send", {
        to: ["hubot", "mona/scout"],
        text: "the build is green",
        ...more,
      });
    const r = await send();
    const asked = w.repoCalls().filter((s) => s.path === "/messages");
    // The silent one is asked once more with the same id, and the other isn't kept from its message.
    expect(asked.map((s) => s.name)).toEqual([
      "i102",
      "i102",
      "i" + String(SCOUT),
    ]);
    const ids = asked.map((s) => at(s.body, "sentId"));
    expect(new Set(ids).size).toBe(1);
    const sentId = String(ids[0]);
    expect(at(r.body, "result", "isError")).toBeUndefined();
    expect(at(r.body, "result", "structuredContent")).toMatchObject({
      sent: [{ to: "mona/scout" }],
      refused: [
        {
          to: "hubot",
          status: 503,
          error: `hubot's inbox isn't answering, so it isn't known whether your message was posted. Try again in a minute or two, with the same words and sent_id: "${sentId}". It's then posted once, whichever it was. Without the sent_id it could be posted twice.`,
        },
      ],
    });
    // Sent to both again with that id: the one that had it says so.
    silent = false;
    const again = await send({ sent_id: sentId });
    expect(at(again.body, "result", "structuredContent")).toMatchObject({
      says: expect.stringContaining(
        "sent to hubot, mona/scout. mona/scout had it from the first time, so nothing was sent there now",
      ) as unknown,
      refused: [],
    });
    expect(
      w
        .repoCalls()
        .filter((s) => s.path === "/messages")
        .slice(3)
        .map((s) => at(s.body, "sentId")),
    ).toEqual([sentId, sentId]);
  });

  it("says a message sent on a fine-grained token goes only up, and not that the token's other acts are refused", async () => {
    const held: Inbox.Held = {
      state: "narrowed",
      why: "it's on a fine-grained token, which can message only whoever answers for it",
    };
    const w = fakeWorld({
      inbox: () => ({
        status: 201,
        body: { messageId: "m-1", held } satisfies Inbox.MessageAnswer,
      }),
    });
    const r = await callTool(w, w.accounts.agent.token, "send", {
      to: "mona",
      text: "stuck: I can't push",
    });
    expect(at(r.body, "result", "structuredContent", "says")).toMatch(
      "On your fine-grained token you may message only your person and the agents above you; each message says so",
    );
  });

  it("says when a message went through though the agent's other acts are refused, and keeps one whose version is on its way home to one recipient's refusal", async () => {
    const held: Inbox.Held = {
      state: "grant-not-home",
      why: "what it may do hasn't reached its home, so it may do nothing else",
    };
    const w = fakeWorld({
      inbox: (s) =>
        s.name === "i102"
          ? {
              status: 503,
              body: {
                type: "grant-pending",
                message:
                  "This agent's grant version 4 hasn't reached its home yet",
              },
            }
          : {
              status: 201,
              body: { messageId: "m-1", held } satisfies Inbox.MessageAnswer,
            },
    });
    const r = await callTool(w, w.accounts.agent.token, "send", {
      to: ["mona/scout", "hubot"],
      text: "stuck: please look at my account",
    });
    expect(at(r.body, "result", "structuredContent")).toEqual({
      says: "Not sent to hubot (This agent's grant version 4 hasn't reached its home yet); sent to mona/scout. githost refuses your other acts (what it may do hasn't reached its home, so it may do nothing else), so you may message only your person and the agents above you; each message says so",
      sent: [{ to: "mona/scout", id: "m-1", held }],
      refused: [
        {
          to: "hubot",
          status: 503,
          error: "This agent's grant version 4 hasn't reached its home yet",
        },
      ],
    });
    // The pending one is asked again once, after its wait (ctx.call), and the others never.
    expect(
      w.repoCalls().map((s) => (s.path === "/messages" ? s.name : "")),
    ).toEqual(["", "i" + String(SCOUT), "i102", "i102"]);
    expect(JSON.stringify(r.body)).toContain(
      "you may message only your person and the agents above you",
    );
  });
});

describe("receipts", () => {
  it("asks each recipient's Inbox about the message sent there, and says what's read and what isn't", async () => {
    const w = fakeWorld({
      inbox: (s) =>
        s.name === "i102"
          ? { status: 404, body: { type: "not-found", message: "Not Found" } }
          : {
              status: 200,
              body: {
                messageId: "m-1",
                sentAt: Date.UTC(2026, 11, 16, 6),
                readAt:
                  s.name === "i" + String(SCOUT)
                    ? Date.UTC(2026, 11, 16, 7)
                    : null,
              } satisfies Inbox.MessageState,
            },
    });
    const r = await callTool(w, w.accounts.agent.token, "receipts", {
      messages: [
        { to: "mona/scout", id: "m-1" },
        { to: "hubot", id: "m-2" },
        { to: "nobody", id: "m-3" },
      ],
    });
    expect(w.repoCalls().map((s) => [s.to, s.name, s.path])).toEqual([
      ["directory", "", "2"],
      ["inbox", "i" + String(SCOUT), "/messages/m-1"],
      ["inbox", "i102", "/messages/m-2"],
    ]);
    expect(at(r.body, "result", "structuredContent")).toEqual({
      says: "All read",
      receipts: [
        {
          to: "mona/scout",
          id: "m-1",
          sent_at: "2026-12-16T06:00:00.000Z",
          read_at: "2026-12-16T07:00:00.000Z",
        },
      ],
      refused: [
        {
          to: "hubot",
          id: "m-2",
          status: 404,
          error: "no such message of yours",
        },
        { to: "nobody", id: "m-3", status: 404, error: "no such account" },
      ],
    });
    const none = await callTool(w, w.accounts.agent.token, "receipts", {
      messages: [{ to: "mona/scout" }],
    });
    expect(at(none.body, "result", "isError")).toBe(true);
  });
});

describe("set_bio", () => {
  it("writes your own line at your own Account, or one of your agents'; a person names whose", async () => {
    const w = fakeWorld({ account: accountAnswer });
    const bio = "Keeps clones fast.";
    const own = await callTool(w, w.accounts.agent.token, "set_bio", { bio });
    expect(at(own.body, "result", "structuredContent")).toEqual({
      says: "mona-bot's page now says: Keeps clones fast.",
      agent: "mona-bot",
      bio,
    });
    expect(w.repoCalls().map((c) => [c.to, c.method, c.path, c.body])).toEqual([
      ["account", "PATCH", "/", { bio }],
    ]);
    const person = w.accounts.person.token;
    const one = await callTool(w, person, "set_bio", {
      agent: "scout",
      bio: "",
    });
    expect(at(one.body, "result", "structuredContent")).toEqual({
      says: "mona/scout's page has no line saying what it's for now.",
      agent: "mona/scout",
      bio: null,
    });
    for (const bad of [{ bio }, { agent: "scout", bio: "x".repeat(161) }]) {
      const r = await callTool(w, person, "set_bio", bad);
      expect(at(r.body, "result", "isError")).toBe(true);
    }
  });
});

describe("whoami", () => {
  it("reads the Account's whoami, names the chain and the session's people, and the goal's title", async () => {
    const w = fakeWorld({ account: accountAnswer, repo: repoAnswer });
    const r = await callTool(w, w.accounts.agent.token, "whoami", {});
    expect(w.repoCalls().map((s) => [s.to, s.name, s.path])).toEqual([
      ["account", "a" + String(2 ** 40 + 1), "/whoami"],
      ["tenant", "t101", "/statuses/around"],
      ["directory", "", "2"],
      ["directory", "", "3"],
      ["repo", "r501", "/issues/7"],
    ]);
    const first = w.repoCalls()[0];
    if (first === undefined) throw new Error("no Account call");
    const claim = await claimAt(first, "auth");
    expect([claim.iss, claim.purpose]).toEqual(["mcp", "profile"]);
    const out = at(r.body, "result", "structuredContent");
    expect(at(out, "owner")).toBe("mona");
    expect(at(out, "chain")).toEqual(["mona"]);
    // What it may start agents on: the wall, before it meets it.
    expect(at(out, "credential")).toEqual({
      kind: "full",
    });
    expect(out).toMatchObject({
      may_start: true,
      models: ["claude-sonnet-5-5"],
      max_effort: null,
    });
    expect(at(out, "git", "email")).toMatch(
      new RegExp("^" + String(SCOUT) + "\\+mona\\.scout@noreply\\."),
    );
    expect(at(out, "budget")).toEqual({
      budget_usd: 10,
      spent_usd: 2.5,
      allotted_usd: 1,
      headroom_usd: 6.5,
      exhausted: false,
    });
    expect(at(out, "session", "started_by")).toBe("mona");
    expect(at(out, "session", "brief")).toBe("Fix the flaky test.");
    expect(at(out, "session", "goal", "title")).toBe("Flaky");
    expect(at(out, "session", "goal", "url")).toMatch(
      /\/mona\/kiosk\/issues\/7$/,
    );
    // The Tenant didn't answer: who it is and what it's for doesn't wait on that.
    expect(at(out, "around_error")).toMatch(/couldn't be read/);
  });

  it("says which commit githost runs and since when, or null where no deploy tagged it", async () => {
    const deployed = fakeWorld({
      account: accountAnswer,
      repo: repoAnswer,
      version: { tag: "997da5bd4", timestamp: "2026-12-16T09:40:00.123456Z" },
    });
    const r = await callTool(
      deployed,
      deployed.accounts.agent.token,
      "whoami",
      {},
    );
    expect(at(r.body, "result", "structuredContent", "githost")).toMatchObject({
      commit: "997da5bd4",
      deployed_at: "2026-12-16T09:40:00.123Z",
    });
    // A tool loaded before a deploy keeps its old parameters in Claude Code (githost#710).
    expect(
      at(r.body, "result", "structuredContent", "githost", "loaded_tools"),
    ).toContain("Pass a newer one");
    const local = fakeWorld({ account: accountAnswer, repo: repoAnswer });
    const l = await callTool(local, local.accounts.agent.token, "whoami", {});
    expect(at(l.body, "result", "structuredContent", "githost")).toMatchObject({
      commit: null,
      deployed_at: null,
    });
  });

  it("says what the agent is on and those around it, without what it can't read or when that was said", async () => {
    const status = (
      agentId: number,
      text: string,
      repoId: number | null,
      at: number,
    ): Tenant.Status.Val => ({
      ...SAID,
      id: at,
      agentId,
      text,
      at,
      issue: repoId === null ? null : { repoId, repo: "mona/kiosk", number: 7 },
    });
    const beside = [
      { agentId: 31, status: status(31, "A secret", 900, 9) },
      { agentId: 32, status: status(32, "On the kiosk", 501, 8) },
      { agentId: 33, status: status(33, "Reading", null, 7) },
      ...Array.from({ length: 12 }, (_, n) => ({
        agentId: 40 + n,
        status: null,
      })),
    ];
    const w = fakeWorld({
      account: accountAnswer,
      repo: repoAnswer,
      reads: answerFor,
      tenant: () => ({
        status: 200,
        body: {
          readsIssues: true,
          own: status(SCOUT, "Moving the carriers", 900, 9),
          maker: { accountId: 101, status: null },
          beside: { agents: beside, total: 15, capped: false },
          made: { agents: [], total: 0, capped: false },
        } satisfies Tenant.Status.Around,
      }),
    });
    const r = await callTool(w, w.accounts.agent.token, "whoami", {});
    const out = at(r.body, "result", "structuredContent");
    const sent = w.repoCalls();
    expect(sent).toHaveLength(6);
    const asked = sent.find((s) => s.path === "/reads/readable");
    expect(asked?.body).toEqual({ names: [], ids: [900, 501] });
    // Its own in full, wherever it is.
    expect(at(out, "status")).toEqual({
      id: 9,
      text: "Moving the carriers",
      issue: "mona/kiosk#7",
      at: "1970-01-01T00:00:00.009Z",
    });
    expect(at(out, "answers_to")).toEqual({ login: "mona", text: null });
    const list = at(out, "beside", "agents");
    expect(Array.isArray(list) ? list.length : 0).toBe(10);
    expect(Array.isArray(list) ? list.slice(0, 3) : null).toEqual([
      {
        login: "32",
        text: "On the kiosk",
        issue: "mona/kiosk#7",
        at: "1970-01-01T00:00:00.008Z",
        session_now: null,
      },
      { login: "51", text: null },
      { login: "50", text: null },
    ]);
    // A person made them all: one that named nothing may be on anything.
    expect(JSON.stringify(out)).not.toContain("Reading");
    expect(JSON.stringify(out)).not.toContain("A secret");
    expect(at(out, "beside", "more")).toBe(5);
    expect(at(out, "beside", "see")).toBe('`statuses` with under: "mona"');
    expect(at(out, "made")).toEqual({ agents: [] });
    // A person answers to no one here.
    const person = await callTool(w, w.accounts.person.token, "whoami", {});
    expect(
      at(person.body, "result", "structuredContent", "beside"),
    ).toBeUndefined();
  });
});

describe("what an agent sees of those around it", () => {
  const val = (agentId: number, repoId: number | null): Tenant.Status.Val => ({
    ...SAID,
    agentId,
    text: "said by " + String(agentId),
    issue: repoId === null ? null : { repoId, repo: "mona/kiosk", number: 7 },
  });
  const NONE: Tenant.Status.Around["made"] = {
    agents: [],
    total: 0,
    capped: false,
  };
  const group = (
    agentId: number,
    repoId: number | null,
  ): Tenant.Status.Around["made"] => ({
    agents: [{ agentId, status: val(agentId, repoId) }],
    total: 1,
    capped: false,
  });
  const look = async (
    body: Partial<Tenant.Status.Around>,
    as: Partial<Principal> = {},
    visibility: (typeof KIOSK)["visibility"] = "private",
  ): Promise<unknown> => {
    const { bindings } = fakeWorld({
      tenant: () => ({
        status: 200,
        body: {
          readsIssues: true,
          own: null,
          maker: null,
          beside: NONE,
          made: NONE,
          ...body,
        } satisfies Tenant.Status.Around,
      }),
      reads: () => ({
        status: 200,
        body: {
          ...ALL_READ,
          found: [{ asked: "mona/kiosk", repo: { ...KIOSK, visibility } }],
        } satisfies Reads.ReadableAnswer,
      }),
    });
    const a = await around({
      bindings,
      principal: { ...AGENT, ...as },
      links: "https://git.example.com",
      session: undefined,
      about: {},
      directory: reads(bindings.directory),
      call: (_callee, fn) => fn("t"),
    });
    return aroundView(a, { accounts: new Map(), agents: new Map() });
  };
  const first = (v: unknown, list: string): unknown => at(v, list, "agents", 0);

  it("shows what names no issue among agents an agent made, and not among a person's", async () => {
    const body = { beside: group(31, null), made: group(32, null) };
    const byPerson = await look(body, { chain: [101] });
    expect(first(byPerson, "beside")).toEqual({
      login: "31",
      text: null,
      hidden: "it didn't name an issue",
    });
    expect(first(byPerson, "made")).toMatchObject({ text: "said by 32" });
    const byAgent = await look(body, { chain: [30, 101] });
    expect(first(byAgent, "beside")).toMatchObject({ text: "said by 31" });
    // The agent above speaks to the ones it made.
    expect(
      at(
        await look(
          { maker: { accountId: 30, status: val(30, null) } },
          { chain: [30, 101] },
        ),
        "answers_to",
        "text",
      ),
    ).toBe("said by 30");
  });

  it("leaves out what names a repository the agent can't read, in any form, and one that isn't there", async () => {
    const said = async (text: string, seen: boolean): Promise<void> => {
      const { agents, ...rest } = group(31, 501);
      const beside = {
        ...rest,
        agents: agents.map((a) => ({
          ...a,
          status: { ...val(31, 501), text },
        })),
      };
      expect(first(await look({ beside }), "beside"), text).toMatchObject(
        seen
          ? { text }
          : {
              text: null,
              hidden: "about a repository or issues you can't read",
            },
      );
    };
    await said("On mona/kiosk#7, in apps/web, as facebook/react does", true);
    await said("On mona/kiosk#7, for mona/scout", true);
    // hubot/kiosk is there, and the agent can't read it; mona/nothing isn't.
    for (const other of [
      "hubot/kiosk#1",
      "_hubot/kiosk_",
      "[it](/hubot/kiosk/issues/1)",
      "https://git.example.com/hubot/kiosk/issues/1",
      "mona/nothing#1",
    ])
      await said("On mona/kiosk#7, after " + other, false);
    // One that names no issue says why, too.
    const { agents } = group(32, null);
    const text = "Reading hubot/kiosk";
    const made = {
      ...group(32, null),
      agents: agents.map((a) => ({ ...a, status: { ...val(32, null), text } })),
    };
    expect(first(await look({ made }), "made")).toMatchObject({
      text: null,
      hidden: "about a repository or issues you can't read",
    });
  });

  it("takes issues and pull requests to read what was said, in public too", async () => {
    for (const visibility of [undefined, "public"] as const)
      for (const readsIssues of [true, false])
        expect(
          first(
            await look({ readsIssues, beside: group(31, 501) }, {}, visibility),
            "beside",
          ),
        ).toMatchObject({ text: readsIssues ? "said by 31" : null });
  });

  it("shows a narrowed token the agent's own status only where it reaches", async () => {
    const token: Principal["token"] = {
      id: "t1",
      scopes: { metadata: "read" },
      repos: [501],
      refs: null,
      paths: null,
      expiresAt: null,
      agentsOrg: null,
    };
    const own = (repoId: number | null) => ({ own: val(AGENT.id, repoId) });
    for (const repoId of [900, null]) {
      const v = await look(own(repoId), { token });
      expect(at(v, "status")).toBeNull();
      expect(at(v, "status_hidden")).toMatch(/doesn't cover/);
      expect(at(await look(own(repoId)), "status")).not.toBeNull();
    }
    expect(at(await look(own(501), { token }), "status")).not.toBeNull();
  });
});

describe("status_since", () => {
  it("gives the plugin the agent's status and what it did since, named by repository", async () => {
    const w = fakeWorld({ tenant: tenantAnswer });
    const r = await callTool(w, w.accounts.agent.token, "status_since", {});
    expect(at(r.body, "result", "structuredContent")).toEqual({
      agent: true,
      status: {
        id: 4,
        text: "Moving the carriers",
        at: "2026-12-03T00:00:00.000Z",
      },
      since: [
        {
          at: "2026-12-03T01:00:00.000Z",
          repo: "mona/kiosk",
          kind: "refs.pushed",
          ref: "refs/heads/carriers",
          head: "0a1b2c3",
        },
        {
          at: "2026-12-03T02:00:00.000Z",
          repo: "mona/kiosk",
          kind: "issues.opened",
          number: 9,
          title: "Carriers drop on retry",
        },
        // A release's id isn't a number anyone names it by: the plugin would call it "issue #12".
        {
          at: "2026-12-03T03:00:00.000Z",
          repo: "mona/kiosk",
          kind: "releases.published",
        },
      ],
      more: false,
    });
    expect(w.repoCalls().map((c) => c.to)).toEqual(["tenant", "directory"]);
    expect(w.repoCalls()[0]?.path).toBe("/statuses/since");
  });

  it("asks nothing for a person: they say what they're on nowhere", async () => {
    const w = fakeWorld({ tenant: tenantAnswer });
    const r = await callTool(w, w.accounts.person.token, "status_since", {});
    expect(at(r.body, "result", "structuredContent")).toEqual({
      agent: false,
      status: null,
      since: [],
      more: false,
    });
    expect(w.repoCalls()).toEqual([]);
  });
});

describe("a session on a person's own machine (begin_session, append_transcript, end_session)", () => {
  it("begins the run, appends whole lines as text by offset, asks where githost's copy ends with empty text, and ends it, each one call with S(mcp, session)", async () => {
    const w = fakeWorld({
      account: (s: Sent): Answer =>
        s.path === "/session/machine"
          ? {
              status: 200,
              body: {
                session: "0123456789abcdef0123",
                transcripts: "githost",
                yes: "ab12",
                again: false,
              },
            }
          : s.method === "PUT"
            ? /\/(?:pictures|subagents)\//.test(s.path)
              ? { status: 200, body: { kept: true } }
              : {
                  status: 200,
                  body: {
                    ok: true,
                    earlier: false,
                    pictures: true,
                    subagents: true,
                    yes: "ab12",
                  },
                }
            : s.path.startsWith("/transcripts/")
              ? { status: 200, body: { bytes: 16, final: false } }
              : { status: 204, body: null },
    });
    const token = w.accounts.agent.token;
    const begun = await callTool(w, token, "begin_session", {
      native_id: "5f0c7a52-1e2b-4c3d-8e9f-0a1b2c3d4e5f",
      machine_id: "0b5e2a4c-6f1d-4e8a",
      machine_name: "Ada's laptop",
    });
    // Whose run, on which githost: without them the plugin sends nothing (parseBegun).
    const said = at(begun.body, "result", "structuredContent");
    expect(said).toMatchObject({
      session: "0123456789abcdef0123",
      transcripts: "githost",
      yes: "ab12",
      again: false,
      agent_id: w.accounts.agent.principal.id,
    });
    expect(typeof at(said, "origin")).toBe("string");
    const appended = await callTool(w, token, "append_transcript", {
      session: "0123456789abcdef0123",
      offset: 8,
      text: '{"b":2}\n',
      yes: "ab12",
    });
    expect(at(appended.body, "result", "structuredContent")).toEqual({
      bytes: 16,
      final: false,
    });
    const asked = await callTool(w, token, "append_transcript", {
      session: "0123456789abcdef0123",
      offset: 16,
      text: "",
    });
    expect(at(asked.body, "result", "structuredContent")).toEqual({
      bytes: 16,
      final: false,
      earlier: false,
      pictures: true,
      subagents: true,
      yes: "ab12",
    });
    const picture = "ab".repeat(32);
    const kept = await callTool(w, token, "append_picture", {
      session: "0123456789abcdef0123",
      picture,
      content_base64: "iVBORw0KGgo=",
      yes: "ab12",
    });
    expect(at(kept.body, "result", "structuredContent")).toEqual({
      kept: true,
    });
    const helped = {
      session: "0123456789abcdef0123",
      call: "toolu_01",
      state: "cut-off",
      text: '{"c":3}\n',
      yes: "ab12",
    };
    const did = await callTool(w, token, "append_subagent", helped);
    expect(at(did.body, "result", "structuredContent")).toEqual({
      kept: true,
    });
    // Nothing goes of a call that's no id, or of one over its size.
    for (const no of [{ call: "../x" }, { text: "x".repeat(1_900_001) }])
      expect(
        at(
          (await callTool(w, token, "append_subagent", { ...helped, ...no }))
            .body,
          "result",
          "isError",
        ),
      ).toBe(true);
    await callTool(w, token, "end_session", {
      session: "0123456789abcdef0123",
      how: "ended",
    });
    const sent = w.repoCalls();
    expect(sent.map((s) => [s.to, s.method, s.path])).toEqual([
      ["account", "POST", "/session/machine"],
      ["account", "POST", "/transcripts/0123456789abcdef0123?start=8&yes=ab12"],
      ["account", "PUT", "/transcripts/0123456789abcdef0123"],
      [
        "account",
        "PUT",
        "/transcripts/0123456789abcdef0123/pictures/" + picture + "?yes=ab12",
      ],
      [
        "account",
        "PUT",
        "/transcripts/0123456789abcdef0123/subagents/toolu_01?state=cut-off&yes=ab12",
      ],
      ["account", "POST", "/session/machine/end"],
    ]);
    expect(sent[0]?.body).toEqual({
      nativeId: "5f0c7a52-1e2b-4c3d-8e9f-0a1b2c3d4e5f",
      machine: { id: "0b5e2a4c-6f1d-4e8a", name: "Ada's laptop" },
    });
    for (const s of sent)
      expect((await claimAt(s, "auth")).purpose).toBe("session");
  });
});

describe("turn_end and turn_rest", () => {
  const goal = {
    sentence: "Index the field notes",
    issue: { repository: "mona/kiosk", number: 7 },
    version: 3,
    state: "working",
    setBy: 7,
  };
  const until = Date.UTC(2026, 11, 18, 9);
  const facts = [
    {
      on: "review",
      person: true,
      until: null,
      what: { account: 7, repoId: 8, thing: "pull/9" },
    },
    {
      on: "message",
      person: false,
      until,
      what: { account: 10, repoId: null, thing: null },
    },
  ];
  const answers = (
    turn: object | null,
    waiting: { status: number; body: unknown },
    watch: object | null = { repoId: 8, thing: "run/41", until },
    ready: object = { groups: [], more: false },
    remoteControlLive = false,
    others: readonly object[] = [],
  ) => ({
    account: (s: { path: string }) =>
      s.path === "/goal/turn"
        ? {
            status: 200,
            body: { goal: turn, moved: false, remoteControlLive, asked: [] },
          }
        : { status: 204, body: null },
    tenant: (s: { path: string }) =>
      s.path === "/waiting" ? waiting : NO_CONTENT,
    inbox: (s: { path: string }) =>
      s.path === "/watches/waiting"
        ? { status: 200, body: { waiting: watch, others } }
        : s.path.startsWith("/ready")
          ? { status: 200, body: ready }
          : NO_CONTENT,
    reads: (s: Sent) => ({
      status: 200,
      body: {
        asOf: 0,
        unread: { names: [], ids: [9] },
        found: ids(s).flatMap((repoId) =>
          repoId === 8
            ? [
                {
                  asked: "mona/kiosk",
                  repo: {
                    repoId,
                    name: "kiosk",
                    ownerLogin: "mona",
                    visibility: "private",
                    archived: false,
                  },
                },
              ]
            : [],
        ),
      },
    }),
  });
  const ids = (s: Sent): readonly number[] =>
    (s.body as { readonly ids: readonly number[] }).ids;
  const review = (repoId: number, title: string) => ({
    kind: "review",
    repoId,
    asks: [
      {
        kind: "review",
        key: "pr|" + String(repoId),
        repo: { repoId, tenantId: 1, visibility: "private" },
        subject: {
          type: "PullRequest",
          title,
          url: "/repos/" + String(repoId) + "/pulls/4",
        },
        reason: "review_requested",
        at: until,
        step: null,
        // Words written there, which turn_end leaves out: it gives each ask's title.
        mentions: [
          {
            by: 101,
            passages: ["@mona/scout is this the right one?"],
            wrote: { what: "comment", id: 13 },
          },
        ],
      },
    ],
    more: false,
  });

  it("gives the goal with its page and what the agent waits on, and counts a nudge", async () => {
    const w = fakeWorld(
      answers(goal, {
        status: 200,
        body: { waiting: facts, lapsed: null, questions: [], elsewhere: [] },
      }),
    );
    const r = await callTool(w, w.accounts.agent.token, "turn_end", {
      nudged: { used_tool: true },
    });
    expect(
      String(at(r.body, "result", "structuredContent", "goal", "url")),
    ).toMatch(/^https?:\/\/[^/]+\/mona\/kiosk\/issues\/7$/);
    expect(at(r.body, "result", "structuredContent")).toMatchObject({
      goal: {
        sentence: "Index the field notes",
        version: 3,
        state: "working",
        set_by: 7,
      },
      waiting: [
        {
          on: "review",
          person: true,
          account: 7,
          repo_id: 8,
          thing: "pull/9",
        },
        {
          on: "message",
          person: false,
          until: "2026-12-18T09:00:00.000Z",
          account: 10,
        },
        {
          on: "watch",
          person: false,
          until: "2026-12-18T09:00:00.000Z",
          repo_id: 8,
          thing: "run/41",
        },
      ],
    });
    const sent = w.repoCalls().filter((s) => s.to !== "directory");
    expect(sent.map((s) => [s.to, s.method, s.path])).toEqual([
      ["account", "POST", "/goal/turn"],
      ["tenant", "GET", "/waiting"],
      ["inbox", "GET", "/watches/waiting"],
      ["inbox", "GET", "/ready?limit=5&times=1&kinds=review%2Capproval%2Ckey"],
    ]);
    expect(sent[0]?.body).toEqual({ nudged: { usedTool: true }, live: null });
  });

  it("a watch on its own goal's issue is nothing it waits on, and any other is, also one set before it (githost#1161)", async () => {
    const none = {
      status: 200,
      body: { waiting: [], lapsed: null, questions: [], elsewhere: [] },
    };
    // The goal is mona/kiosk#7, and that repository is 501 (REPO's).
    const own = { repoId: 501, thing: "issue/7", until };
    const waits = async (watch: object | null, others: object[] = []) => {
      const w = fakeWorld(
        answers(goal, none, watch, undefined, undefined, others),
      );
      const r = await callTool(w, w.accounts.agent.token, "turn_end", {});
      return at(r.body, "result", "structuredContent", "waiting");
    };
    expect(await waits(own)).toEqual([]);
    const build = { repoId: 501, thing: "run/41", until: until - 1 };
    const shown = { on: "watch", person: false, repo_id: 501 };
    expect(await waits(own, [build])).toMatchObject([
      { ...shown, thing: "run/41" },
    ]);
    // Another repository's issue of that number, and that repository's pull request.
    for (const other of [
      { ...own, repoId: 8 },
      { ...own, thing: "pull/7" },
    ])
      expect(await waits(other)).toMatchObject([
        { on: "watch", repo_id: other.repoId, thing: other.thing },
      ]);
  });

  it("names everybody a word that asked nothing went to (githost#1161)", async () => {
    const word = { on: "mention", person: false, until };
    const what = { account: 101, repoId: 501, thing: "issue/9" };
    const w = fakeWorld(
      answers(
        goal,
        {
          status: 200,
          body: {
            waiting: [{ ...word, what, accounts: [101, 7] }],
            lapsed: null,
            questions: [],
            elsewhere: [],
          },
        },
        null,
      ),
    );
    const r = await callTool(w, w.accounts.agent.token, "turn_end", {});
    expect(at(r.body, "result", "structuredContent", "waiting")).toMatchObject([
      { on: "mention", person: false, account: 101, accounts: [101, 7] },
    ]);
  });

  it("waits on what it just asked in a comment, before its home has heard of it (githost#1026)", async () => {
    const asked = {
      on: "mention",
      account: 101,
      repoId: 501,
      thing: "issue/9",
    };
    const at7 = 1_766_000_000_000;
    const home = (waiting: object[], questions: object[]) => ({
      status: 200,
      body: { waiting, lapsed: null, questions, elsewhere: [] },
    });
    const ends = async (
      turn: object | null,
      told: ReturnType<typeof home>,
    ): Promise<unknown> => {
      const all = answers(turn, told, null);
      const w = fakeWorld({
        ...all,
        account: (s: { path: string }) =>
          s.path === "/goal/turn"
            ? {
                status: 200,
                body: {
                  goal: turn,
                  moved: false,
                  remoteControlLive: false,
                  asked: [{ ...asked, at: at7 }],
                },
              }
            : { status: 204, body: null },
      });
      const r = await callTool(w, w.accounts.agent.token, "turn_end", {});
      return at(r.body, "result", "structuredContent");
    };
    const waits = [
      {
        on: "mention",
        person: true,
        account: 101,
        repo_id: 501,
        thing: "issue/9",
        asks: true,
      },
    ];
    const open = [
      { to: "mona", on: "mona/kiosk#9", at: new Date(at7).toISOString() },
    ];
    expect(await ends(goal, home([], []))).toMatchObject({
      waiting: waits,
      questions: open,
    });
    // Heard of by now, it's said once.
    const { on, ...what } = asked;
    const both = await ends(
      goal,
      home(
        [
          {
            on,
            person: true,
            until: null,
            what: { ...what, at: at7 },
            asks: true,
          },
        ],
        [{ ...what, at: at7 }],
      ),
    );
    expect(at(both, "waiting")).toEqual(waits);
    expect(at(both, "questions")).toHaveLength(1);
    // With no goal too.
    expect(await ends(null, home([], []))).toMatchObject({ questions: open });
  });

  it("says a window was left, and reads nothing more for it", async () => {
    const w = fakeWorld({
      account: () => ({
        status: 200,
        body: { goal: null, moved: true, remoteControlLive: false },
      }),
    });
    const r = await callTool(w, w.accounts.agent.token, "turn_end", {
      live: 41,
    });
    expect(at(r.body, "result", "structuredContent")).toEqual({
      goal: null,
      waiting: [],
      ready: [],
      moved: true,
    });
    const sent = w.repoCalls().filter((s) => s.to !== "directory");
    expect(sent.map((s) => [s.to, s.path, s.body])).toEqual([
      ["account", "/goal/turn", { nudged: null, live: 41 }],
    ]);
  });

  it("counts a live Remote Control link as waiting on its person (#412)", async () => {
    const w = fakeWorld(
      answers(
        goal,
        {
          status: 200,
          body: { waiting: [], lapsed: null, questions: [], elsewhere: [] },
        },
        null,
        { groups: [], more: false },
        true,
      ),
    );
    const r = await callTool(w, w.accounts.agent.token, "turn_end", {});
    expect(at(r.body, "result", "structuredContent", "waiting")).toEqual([
      { on: "remote_control", person: true },
    ]);
  });

  it("counts a step its person has been asked about as waiting on them (#1004)", async () => {
    const world = answers(
      goal,
      {
        status: 200,
        body: { waiting: [], lapsed: null, questions: [], elsewhere: [] },
      },
      null,
    );
    const w = fakeWorld({
      ...world,
      account: (s: { path: string }) =>
        s.path === "/goal/turn"
          ? {
              status: 200,
              body: {
                goal,
                moved: false,
                remoteControlLive: false,
                stepAsked: true,
                asked: [],
              },
            }
          : { status: 204, body: null },
    });
    const r = await callTool(w, w.accounts.agent.token, "turn_end", {});
    expect(at(r.body, "result", "structuredContent", "waiting")).toEqual([
      { on: "permission", person: true },
    ]);
  });

  it("with nothing pending at home, asks the other owners it last acted in; one that's gone holds nothing, one that fails fails it", async () => {
    const world = (
      home: readonly object[],
      other: { status: number; body: unknown },
    ) => {
      const base = answers(goal, NO_CONTENT, null);
      return fakeWorld({
        ...base,
        tenant: (s: Sent) =>
          s.path !== "/waiting"
            ? NO_CONTENT
            : s.name === "t900"
              ? other
              : s.name === "t901"
                ? {
                    status: 404,
                    body: { type: "not-found", message: "Not Found" },
                  }
                : {
                    status: 200,
                    body: {
                      waiting: home,
                      questions: [],
                      lapsed: null,
                      elsewhere: [900, 901],
                    },
                  },
      });
    };
    const there = {
      status: 200,
      body: {
        waiting: facts.slice(0, 1),
        lapsed: null,
        questions: [],
        elsewhere: [],
      },
    };
    const asked = (w: ReturnType<typeof world>) =>
      w.repoCalls().filter((s) => s.path === "/waiting").length;

    const away = world([], there);
    const r = await callTool(away, away.accounts.agent.token, "turn_end", {});
    expect(at(r.body, "result", "structuredContent")).toMatchObject({
      waiting: [{ on: "review", person: true, repo_id: 8, thing: "pull/9" }],
    });
    expect(asked(away)).toBe(3);

    // Something pending at home already lets it rest: nobody else is asked.
    const busy = world(facts.slice(1), there);
    await callTool(busy, busy.accounts.agent.token, "turn_end", {});
    expect(asked(busy)).toBe(1);

    const down = world([], {
      status: 503,
      body: { type: "unavailable", message: "down" },
    });
    const failed = await callTool(
      down,
      down.accounts.agent.token,
      "turn_end",
      {},
    );
    expect(at(failed.body, "result", "isError")).toBe(true);
  });

  it("says what waits on the agent itself, as /user/ready would: nothing it can't read now, and no words of one unchecked", async () => {
    const w = fakeWorld(
      answers(
        goal,
        {
          status: 200,
          body: { waiting: [], lapsed: null, questions: [], elsewhere: [] },
        },
        null,
        {
          groups: [
            review(8, "Mend the index"),
            review(7, "Lost since"),
            review(9, "Unchecked"),
          ],
          more: false,
        },
      ),
    );
    const r = await callTool(w, w.accounts.agent.token, "turn_end", {});
    const ready = at(r.body, "result", "structuredContent", "ready");
    expect(ready).toEqual([
      {
        kind: "review",
        title: "Mend the index",
        url: expect.stringMatching(/\/mona\/kiosk\/pull\/4$/) as string,
        since: "2026-12-18T09:00:00Z",
      },
    ]);
    expect(w.repoCalls().filter((s) => s.to === "reads")).toHaveLength(1);
    // Its goal's check doesn't rest on this read.
    const facts = answers(goal, {
      status: 200,
      body: { waiting: [], lapsed: null, questions: [], elsewhere: [] },
    });
    const down = fakeWorld({
      ...facts,
      inbox: (s: { path: string }) =>
        s.path.startsWith("/ready")
          ? { status: 503, body: { type: "unavailable", message: "down" } }
          : facts.inbox(s),
    });
    const said = await callTool(
      down,
      down.accounts.agent.token,
      "turn_end",
      {},
    );
    expect(at(said.body, "result", "structuredContent")).toMatchObject({
      goal: { version: 3 },
      ready: [],
    });
  });

  it("names its open questions to people, with a goal or without, in one read (githost#886)", async () => {
    const questions = [
      { account: 101, repoId: 501, thing: "issue/7", at: until },
      { account: 101, repoId: null, thing: null, at: until },
      { account: 101, repoId: 404, thing: "issue/1", at: until },
    ];
    const said = [
      { to: "mona", on: "mona/kiosk#7", at: "2026-12-18T09:00:00.000Z" },
      { to: "mona", at: "2026-12-18T09:00:00.000Z" },
    ];
    for (const of of [goal, null]) {
      const w = fakeWorld(
        answers(
          of,
          {
            status: 200,
            body: { waiting: [], questions, lapsed: null, elsewhere: [] },
          },
          null,
        ),
      );
      const r = await callTool(w, w.accounts.agent.token, "turn_end", {});
      expect(at(r.body, "result", "structuredContent", "questions")).toEqual(
        said,
      );
    }
  });

  it("with nothing pending, says whose answer never came, by name", async () => {
    const person = { id: 101, login: "mona" };
    const world = (waiting: readonly object[]) => {
      const lapsed = { on: "mention", account: person.id, at: until };
      const w = fakeWorld(
        answers(
          goal,
          {
            status: 200,
            body: { waiting, lapsed, questions: [], elsewhere: [] },
          },
          null,
        ),
      );
      return callTool(w, w.accounts.agent.token, "turn_end", {});
    };
    const alone = await world([]);
    expect(at(alone.body, "result", "structuredContent")).toMatchObject({
      waiting: [],
      unanswered: {
        to: person.login,
        at: "2026-12-18T09:00:00.000Z",
      },
    });
    const beside = await world(facts);
    expect(
      at(beside.body, "result", "structuredContent", "unanswered"),
    ).toBeUndefined();
  });

  it("with no goal, keeps what it waits on, its last word only where it asked in it, and ends the turn whatever becomes of that (githost#653)", async () => {
    const nothing = { goal: null, waiting: [], ready: [], questions: [] };
    const end = async (waiting: { status: number; body: unknown }) => {
      const w = fakeWorld(answers(null, waiting));
      const r = await callTool(w, w.accounts.agent.token, "turn_end", {});
      expect(at(r.body, "result", "structuredContent")).toEqual(nothing);
      return w.repoCalls();
    };
    const [review, message] = facts;
    const kept = async (...waiting: unknown[]): Promise<unknown> => {
      const sent = await end({
        status: 200,
        body: { waiting, lapsed: null, questions: [], elsewhere: [] },
      });
      expect(sent.map((s) => s.path)).toEqual([
        "/goal/turn",
        "/waiting",
        "/goal/rest",
      ]);
      return sent[2]?.body;
    };
    const rest = {
      version: null,
      as: "waiting",
      wakeAt: null,
      lookAt: null,
      said: null,
    };
    // A report, as far as anyone knows: not waited on.
    expect(await kept(message)).toEqual({
      ...rest,
      on: [],
      what: [],
      personOnly: false,
    });
    expect(
      await kept(review, { ...message, person: true, asks: true }),
    ).toEqual({
      ...rest,
      on: ["review", "message"],
      what: [
        { on: "review", account: 7, repoId: 8, thing: "pull/9" },
        {
          on: "message",
          account: 10,
          repoId: null,
          thing: null,
          asks: true,
        },
      ],
      personOnly: true,
    });
    // Nothing certain at home: the other owners it last acted in are asked, as with a goal.
    const away = fakeWorld({
      ...answers(null, NO_CONTENT),
      tenant: (s: Sent) => ({
        status: 200,
        body:
          s.name === "t9"
            ? {
                waiting: [review, message],
                lapsed: null,
                questions: [],
                elsewhere: [],
              }
            : {
                waiting: [message],
                lapsed: null,
                questions: [],
                elsewhere: [9],
              },
      }),
    });
    await callTool(away, away.accounts.agent.token, "turn_end", {});
    expect(away.repoCalls().at(-1)?.body).toMatchObject({
      on: ["review"],
      personOnly: true,
    });
    const failing = await end({
      status: 503,
      body: { type: "unavailable", message: "down" },
    });
    expect(failing.some((s) => s.path === "/goal/rest")).toBe(false);
  });

  it("with the home failing and a goal, fails rather than say nothing is pending", async () => {
    const down = fakeWorld(
      answers(goal, {
        status: 503,
        body: { type: "unavailable", message: "down" },
      }),
    );
    const failed = await callTool(
      down,
      down.accounts.agent.token,
      "turn_end",
      {},
    );
    expect(at(failed.body, "result", "isError")).toBe(true);
  });

  it("says a rest in auth's terms, its wake-up in ms", async () => {
    const w = fakeWorld(answers(goal, NO_CONTENT));
    const r = await callTool(w, w.accounts.agent.token, "turn_rest", {
      version: 3,
      as: "waiting",
      on: ["review", "wake"],
      what: [{ on: "review", account: 7, repo_id: 8, thing: "pull/9" }],
      person_only: false,
      wake_at: "2026-12-18T09:00:00Z",
      look_at: "2026-12-18T10:00:00Z",
    });
    expect(at(r.body, "result", "structuredContent")).toEqual({
      rested: "waiting",
    });
    const sent = w.repoCalls();
    expect(sent.map((s) => [s.to, s.method, s.path])).toEqual([
      ["account", "POST", "/goal/rest"],
    ]);
    expect(sent[0]?.body).toEqual({
      version: 3,
      as: "waiting",
      on: ["review", "wake"],
      what: [{ on: "review", account: 7, repoId: 8, thing: "pull/9" }],
      personOnly: false,
      wakeAt: until,
      lookAt: until + 3_600_000,
      said: null,
    });
    for (const bad of [
      { version: 3, as: "asleep" },
      { version: 3, as: "idle", on: ["Not a kind!"] },
      { version: 3, as: "idle", wake_at: "soon" },
      { version: 3, as: "waiting", look_at: "in an hour" },
      { version: 3, as: "waiting", what: [{ account: 7 }] },
    ]) {
      const refused = await callTool(
        w,
        w.accounts.agent.token,
        "turn_rest",
        bad,
      );
      expect(at(refused.body, "result", "isError")).toBe(true);
    }
  });
});

describe("turn_rest, stopping short", () => {
  it("passes on what the agent last said, and stops all the same where that can't be read (githost#1157)", async () => {
    const own = { id: 5, text: "Waiting for the depths.", at: 1_000 };
    const since = { own, acted: [], more: false, retainedSince: 0 };
    for (const [tenant, said] of [
      [
        { status: 200, body: since },
        { text: own.text, at: own.at },
      ],
      [{ status: 200, body: { ...since, own: null } }, null],
      [{ status: 503, body: { type: "unavailable", message: "down" } }, null],
    ] as const) {
      const w = fakeWorld({
        account: () => ({ status: 204, body: null }),
        tenant: () => tenant,
      });
      await callTool(w, w.accounts.agent.token, "turn_rest", {
        version: 3,
        as: "idle",
      });
      const rests = w.repoCalls().filter((s) => s.path === "/goal/rest");
      expect(rests.map((s) => at(s.body, "said"))).toEqual([said]);
    }
  });
});

describe("keep_timers", () => {
  const timer = {
    id: "ab12",
    words: "Check the tide tables.",
    cron: "53 * * * *",
    every: "Every hour",
    repeats: true,
  };

  it("carries the agent's timers to its Account, their times in ms, and back what to set again", async () => {
    const dueAt = Date.parse("2026-12-22T21:55:00Z");
    const w = fakeWorld({
      account: () => ({
        status: 200,
        body: {
          moved: false,
          restore: [{ ...timer, dueAt }],
          refused: [],
          wakes: true,
        },
      }),
    });
    const args = {
      process: "p1",
      timers: [
        { ...timer, due_at: "2026-12-22T21:55:00Z" },
        {
          ...timer,
          id: "ef56",
          words: undefined,
          was: "ab11",
          due_at: "2026-12-22T21:55:00Z",
        },
      ],
      gone: ["cd34"],
    };
    const r = await callTool(w, w.accounts.agent.token, "keep_timers", args);
    expect(at(r.body, "result", "structuredContent")).toEqual({
      moved: false,
      restore: [
        {
          id: timer.id,
          words: timer.words,
          cron: timer.cron,
          repeats: true,
          due_at: "2026-12-22T21:55:00.000Z",
        },
      ],
      refused: [],
      wakes: true,
    });
    expect(w.repoCalls().map((s) => [s.to, s.method, s.path, s.body])).toEqual([
      [
        "account",
        "PUT",
        "/timers",
        {
          process: "p1",
          noRule: false,
          live: null,
          timers: [
            { ...timer, was: null, dueAt },
            { ...timer, id: "ef56", words: null, was: "ab11", dueAt },
          ],
          gone: ["cd34"],
        },
      ],
    ]);
    for (const bad of [
      { process: "p1", timers: [{ ...timer, due_at: "soon" }] },
      { process: "p1", timers: [timer] },
    ]) {
      const no = await callTool(w, w.accounts.agent.token, "keep_timers", bad);
      expect(at(no.body, "result", "isError")).toBe(true);
    }
  });
});

describe("carry_question", () => {
  const ID = "0123456789abcdef0123";

  it("asks for a yes that waits for this very step, and hears once that nothing holds a question (githost#918)", async () => {
    const step = {
      step: "toolu_2",
      tool: "Bash",
      input: '{"command":"make deploy"}',
      folder: "/srv/harbor",
    };
    const w = fakeWorld({
      account: (s) => ({
        status: 200,
        body:
          s.path === "/questions/use"
            ? { yes: { id: ID } }
            : { moved: false, id: ID, held: false, allowed: false },
      }),
    });
    const send = async (args: Record<string, unknown>): Promise<unknown> =>
      at(
        (await callTool(w, w.accounts.agent.token, "carry_question", args))
          .body,
        "result",
      );
    expect(await send({ use: step })).toMatchObject({
      structuredContent: { yes: { id: ID } },
    });
    expect(
      await send({
        open: {
          ...step,
          digest: "ab".repeat(32),
          held: false,
          rule: "Bash(make deploy:*)",
        },
      }),
    ).toMatchObject({ structuredContent: { held: false, allowed: false } });
    expect(w.repoCalls().map((s) => s.body)).toMatchObject([
      step,
      { ...step, held: false, rule: "Bash(make deploy:*)" },
    ]);
    expect(await send({ use: step, take: ID })).toMatchObject({
      isError: true,
    });
  });

  const question = {
    step: "toolu_1",
    tool: "Bash",
    input: '{"command":"ls"}',
    digest: "ab".repeat(32),
  };

  it("carries what Claude Code asks to the agent's Account, takes the answer, and says how it ended", async () => {
    const answer = { answer: "no", words: "Not now.", digest: question.digest };
    const w = fakeWorld({
      account: (s) =>
        s.path === "/questions"
          ? { status: 200, body: { moved: false, id: ID } }
          : s.path.endsWith("/take")
            ? { status: 200, body: { answer } }
            : { status: 204, body: null },
    });
    const send = async (args: Record<string, unknown>): Promise<unknown> =>
      at(
        (await callTool(w, w.accounts.agent.token, "carry_question", args))
          .body,
        "result",
      );
    expect(
      await send({ open: question, live: 7, no_data_rule: true }),
    ).toMatchObject({ structuredContent: { moved: false, id: ID } });
    expect(await send({ take: ID, live: 7 })).toMatchObject({
      structuredContent: { answer },
    });
    for (const how of [
      { how: "refused" },
      { how: "allowed", result: "failed" },
    ])
      expect(await send({ over: ID, ...how })).toMatchObject({
        structuredContent: { over: true },
      });
    expect(w.repoCalls().map((s) => [s.method, s.path, s.body])).toEqual([
      [
        "POST",
        "/questions",
        {
          ...question,
          hidden: null,
          reason: null,
          folder: null,
          helper: null,
          live: 7,
          noRule: true,
          held: true,
          rule: null,
          uses: false,
          points: false,
        },
      ],
      ["POST", "/questions/" + ID + "/take", { live: 7 }],
      [
        "POST",
        "/questions/" + ID + "/over",
        { live: null, how: "refused", result: null },
      ],
      [
        "POST",
        "/questions/" + ID + "/over",
        { live: null, how: "allowed", result: "failed" },
      ],
    ]);
    // Under a data rule, that something is asked and no more.
    expect(
      await send({
        open: { ...question, tool: "", input: "", hidden: "rule" },
      }),
    ).toMatchObject({ structuredContent: { id: ID } });
    for (const bad of [
      {},
      { take: ID, over: ID, how: "refused" },
      { over: ID, how: "started" },
      { over: ID, how: "allowed", result: "well" },
      { over: ID, how: "refused", result: "failed" },
      { open: { ...question, digest: "ab" } },
      { open: { ...question, hidden: "some" } },
      { open: { ...question, tool: "" } },
    ])
      expect(await send(bad)).toMatchObject({ isError: true });
  });

  it("says in its text that the session isn't at work yet, by the type the plugin asks again on", async () => {
    const w = fakeWorld({
      account: () => ({
        status: 409,
        body: { type: "not-running", message: "The session isn't at work" },
      }),
    });
    const { body } = await callTool(
      w,
      w.accounts.agent.token,
      "carry_question",
      { open: question },
    );
    // Claude Code leaves an error's structured content out, so the last line is what the plugin reads (errorOf).
    const text = at(at(at(at(body, "result"), "content"), 0), "text");
    expect(
      JSON.parse(String(text).split("\n").at(-1) ?? "") as unknown,
    ).toMatchObject({ status: 409, type: "not-running" });
  });

  it("says whether its token is a runner's session's, and asks nobody", async () => {
    const w = fakeWorld();
    for (const [who, runner] of [
      ["agent", false],
      ["running", true],
    ] as const)
      expect(
        at(
          (
            await callTool(w, w.accounts[who].token, "carry_question", {
              here: true,
            })
          ).body,
          "result",
        ),
      ).toMatchObject({ structuredContent: { runner } });
    expect(w.repoCalls()).toEqual([]);
  });
});

describe("report_usage", () => {
  it("sends the plugin's turns in auth's terms with S(mcp, session), and says a spent budget", async () => {
    const w = fakeWorld({ account: accountAnswer });
    const r = await callTool(w, w.accounts.agent.token, "report_usage", {
      session: "0123456789abcdef0123",
      turns: [
        {
          turn: "w-RITER_0123.1",
          state: "idle",
          at: "2026-12-14T10:00:00Z",
          usage: [
            {
              model: "claude-opus-5-5",
              input_tokens: 10,
              output_tokens: 20,
              cache_read_input_tokens: 30,
              long_prompts: { output_tokens: 5, cache_read_input_tokens: 25 },
            },
          ],
        },
      ],
    });
    const sent = w.repoCalls();
    expect(sent.map((s) => [s.to, s.method, s.path])).toEqual([
      ["account", "POST", "/session/usage"],
      // Who lowered its budget, by name.
      ["directory", "BATCH", "2"],
    ]);
    expect(sent[0]?.body).toEqual({
      session: "0123456789abcdef0123",
      turns: [
        {
          turn: "w-RITER_0123.1",
          state: "idle",
          at: Date.UTC(2026, 11, 14, 10),
          usage: [
            {
              model: "claude-opus-5-5",
              input: 10,
              output: 20,
              cacheCreation: 0,
              cacheRead: 30,
              cacheCreation1h: 0,
              long: {
                input: 0,
                output: 5,
                cacheCreation: 0,
                cacheRead: 25,
                cacheCreation1h: 0,
              },
            },
          ],
        },
      ],
    });
    const first = sent[0];
    if (first === undefined) throw new Error("no Account call");
    expect((await claimAt(first, "auth")).purpose).toBe("session");
    expect(at(r.body, "result", "structuredContent")).toMatchObject({
      exhausted: true,
      budget: { headroom_usd: 0, lowered_by: "mona" },
      ended: true,
    });
    const bad = await callTool(w, w.accounts.agent.token, "report_usage", {
      session: "0123456789abcdef0123",
      turns: [
        { turn: "w-RITER_0123.2", state: "busy", at: "2026-12-14T10:00:00Z" },
      ],
    });
    expect(at(bad.body, "result", "isError")).toBe(true);
    expect(w.repoCalls()).toHaveLength(2);
  });
});

describe("the code tools", () => {
  const code = (w: ReturnType<typeof fakeWorld>) =>
    w.repoCalls().filter((s) => s.to === "reads");

  it("read_file reads the blob as the caller, a part at a time, and needs a path", async () => {
    const w = fakeWorld({ reads: answerFor });
    const r = await callTool(w, w.accounts.person.token, "read_file", {
      repo: "mona/kiosk",
      path: "/docs//README.md/",
      ref: "main",
    });
    const [c] = code(w);
    if (c === undefined) throw new Error("no code read");
    expect([c.path, c.body]).toEqual([
      "/code/blob",
      {
        repo: { owner: "mona", name: "kiosk" },
        params: { path: "docs/README.md", ref: "main" },
      },
    ]);
    expect(await claimAt(c, "repo")).toMatchObject({ purpose: "code" });
    const out = at(r.body, "result", "structuredContent");
    expect(at(out, "content")).toBe('"# kiosk"');
    expect(at(out, "binary")).toBe(false);
    expect(at(out, "truncated")).toBe(false);
    const none = await callTool(w, w.accounts.person.token, "read_file", {
      repo: "mona/kiosk",
      path: "/",
    });
    expect(at(none.body, "result", "isError")).toBe(true);
  });

  it("read_file says where a Git LFS pointer's contents are, or that they aren't here, and nothing of LFS for any other file", async () => {
    const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${"a1".repeat(32)}\nsize 4404019\n`;
    const read = async (text: string, is = "missing", coming?: true) => {
      const w = fakeWorld({
        reads: (s) =>
          s.path === "/lfs/batch"
            ? {
                status: 200,
                body: {
                  most: 5e9,
                  files: [{ oid: "a1".repeat(32), bytes: 4404019, is, coming }],
                },
              }
            : s.path === "/code/blob"
              ? {
                  status: 200,
                  body: new TextEncoder().encode(text),
                  headers: {
                    "x-githost-oid": "c".repeat(40),
                    "x-githost-size": String(text.length),
                  },
                }
              : answerFor(s),
      });
      const r = await callTool(w, w.accounts.person.token, "read_file", {
        repo: "mona/kiosk",
        path: "film.mp4",
      });
      return at(r.body, "result", "structuredContent");
    };
    const out = await read(pointer);
    expect(at(out, "content")).toBe(pointer);
    expect(at(out, "git_lfs", "size")).toBe(4404019);
    expect(at(out, "git_lfs", "note")).toContain("aren't on githost");
    expect(at(out, "git_lfs", "url")).toBeUndefined();
    expect(
      at(await read(pointer, "missing", true), "git_lfs", "note"),
    ).toContain("still bringing its contents from GitHub");
    const here = await read(pointer, "here");
    expect(at(here, "git_lfs", "url")).toMatch(
      /\/mona\/kiosk\/raw\?path=film\.mp4$/,
    );
    expect(at(here, "git_lfs", "note")).toContain("are on githost");
    expect(at(await read("# kiosk"), "git_lfs")).toBeUndefined();
  });

  it("read_file links a wiki's page to the page, and any other read to the file", async () => {
    const w = fakeWorld({ reads: answerFor });
    const pageOf = async (args: Record<string, unknown>): Promise<string> =>
      String(
        at(
          (await callTool(w, w.accounts.person.token, "read_file", args)).body,
          "result",
          "structuredContent",
          "page",
        ),
      );
    const repo = "mona/kiosk.wiki";
    expect(await pageOf({ repo, path: "guide/Setup-notes.md" })).toMatch(
      /\/mona\/kiosk\/wiki\/Setup-notes$/,
    );
    // An older version, some of its lines, a file that's no page, and a file in a repository.
    for (const args of [
      { repo, path: "Home.md", ref: "main" },
      { repo, path: "Home.md", start_line: 1 },
      { repo, path: "_Sidebar.md" },
    ])
      expect(await pageOf(args)).toContain("/mona/kiosk.wiki/blob?");
    expect(await pageOf({ repo: "mona/kiosk", path: "Home.md" })).toContain(
      "/mona/kiosk/blob?",
    );
  });

  it("reads a whole number from its digits wherever a tool takes one, and nothing else", () => {
    const schema = object(
      {
        n: { type: "integer" },
        maybe: { type: ["integer", "null"] },
        either: { type: ["string", "integer"] },
        text: { type: "string" },
        list: { type: "array", items: { type: "integer" } },
        each: {
          type: "array",
          items: object({ line: { type: "integer" } }, []),
        },
        inner: object({ number: { type: "integer" } }, []),
        flag: { type: "boolean" },
        flagged: { type: ["boolean", "null"] },
        said: { type: ["boolean", "string"] },
      },
      [],
    );
    // A session that began before the tool took a flag sends it as text (githost#710).
    expect(
      named(schema, { flag: "true", flagged: "false", said: "true" }),
    ).toEqual({ flag: true, flagged: false, said: "true" });
    for (const flag of ["", "True", "1", "yes"])
      expect(named(schema, { flag })).toEqual({ flag });
    expect(
      named(schema, {
        n: "111",
        maybe: "5",
        either: "6",
        text: "7",
        list: ["8", 9],
        each: [{ line: "10" }],
        inner: { number: "11" },
      }),
    ).toEqual({
      n: 111,
      maybe: 5,
      either: "6",
      text: "7",
      list: [8, 9],
      each: [{ line: 10 }],
      inner: { number: 11 },
    });
    // A session that began before the tool took a list or an object sends it as text.
    expect(
      named(schema, { list: "[8]", each: '[{"line":"10"}]', text: "[1]" }),
    ).toEqual({ list: [8], each: [{ line: 10 }], text: "[1]" });
    expect(named(schema, { inner: '{"number":11}', list: "{}" })).toEqual({
      inner: { number: 11 },
      list: "{}",
    });
    for (const n of ["", "1.5", "1e3", "#7", "12345678901234567890"])
      expect(named(schema, { n })).toEqual({ n });
  });

  it("takes an agent by the name its list gives it, `login`, in every tool that asks for one (githost#1178)", async () => {
    const w = fakeWorld({
      account: accountAnswer,
      tenant: tenantAnswer,
      reads: answerFor,
    });
    const r = await callTool(w, w.accounts.person.token, "agent", {
      login: "mona/scout",
    });
    expect(at(r.body, "result", "structuredContent", "agent")).toBe(
      "mona/scout",
    );
    const both = await callTool(w, w.accounts.person.token, "agent", {
      login: "mona/scout",
      agent: "mona/kit",
    });
    expect(JSON.stringify(at(both.body, "result", "content"))).toContain(
      "agent and login are the same thing: give one",
    );
  });

  it("refuses an argument the tool doesn't take, naming the closest one, and reads nothing", async () => {
    const w = fakeWorld({ reads: answerFor });
    const said = async (args: Record<string, unknown>): Promise<string> => {
      const r = await callTool(w, w.accounts.person.token, "read_file", args);
      expect(at(r.body, "result", "isError")).toBe(true);
      return JSON.stringify(at(r.body, "result", "content"));
    };
    expect(
      await said({ repo: "mona/kiosk", path: "README.md", reff: "dev" }),
    ).toContain("no argument reff: did you mean ref?");
    expect(await said({ repo: "mona/kiosk", file: "README.md" })).toContain(
      "no argument file: this tool takes repo, path",
    );
    expect(code(w)).toEqual([]);
  });

  it("read_file reads a range of lines, numbered when asked, and says which lines it gave", async () => {
    const text = "one\ntwo\nthree\nfour\n";
    const w = fakeWorld({
      reads: () => ({
        status: 200,
        body: new TextEncoder().encode(text),
        headers: { "x-githost-oid": "c".repeat(40) },
      }),
    });
    const read = async (args: Readonly<Record<string, unknown>>) =>
      at(
        (
          await callTool(w, w.accounts.person.token, "read_file", {
            repo: "mona/kiosk",
            path: "a.txt",
            ...args,
          })
        ).body,
        "result",
      );
    const whole = await read({});
    expect([
      at(whole, "structuredContent", "content"),
      at(whole, "structuredContent", "start_line"),
      at(whole, "structuredContent", "end_line"),
      at(whole, "structuredContent", "lines"),
    ]).toEqual([text, 1, 4, 4]);
    const two = at(
      await read({ start_line: 2, end_line: 3, numbered: true }),
      "structuredContent",
    );
    expect([
      at(two, "content"),
      at(two, "start_line"),
      at(two, "end_line"),
    ]).toEqual(["2\ttwo\n3\tthree\n", 2, 3]);
    expect(String(at(two, "page"))).toMatch(/#L2-L3$/);
    // To the end, from line 4; past the last line, refused.
    expect(
      at(await read({ start_line: 4 }), "structuredContent", "content"),
    ).toBe("four\n");
    expect(at(await read({ start_line: 9 }), "isError")).toBe(true);
    expect(at(await read({ start_line: 3, end_line: 2 }), "isError")).toBe(
      true,
    );
  });

  it("read_file's numbered part fits the result whole, and its cursor starts at the first line it left out", async () => {
    const text = "\n".repeat(60_000);
    const w = fakeWorld({
      reads: () => ({
        status: 200,
        body: new TextEncoder().encode(text),
        headers: { "x-githost-oid": "c".repeat(40) },
      }),
    });
    const r = await callTool(w, w.accounts.person.token, "read_file", {
      repo: "mona/kiosk",
      path: "blank.txt",
      numbered: true,
    });
    const out = at(r.body, "result", "structuredContent");
    const content = String(at(out, "content"));
    const last = Number(at(out, "end_line"));
    expect(at(out, "truncated")).toBe(true);
    // Every line it claims is in the content, numbered, and the next part starts after the last.
    expect(content.endsWith(String(last) + "\t\n")).toBe(true);
    expect(at(out, "next_offset")).toBe(last);
    expect(JSON.stringify(content).length).toBeLessThanOrEqual(88_000);
    expect(JSON.stringify(at(r.body, "result", "content"))).not.toMatch(/cut/);
  });

  it("list_tree and log send main's limits; log with a path reads its history and gives its cursor", async () => {
    const w = fakeWorld({ reads: answerFor });
    await callTool(w, w.accounts.person.token, "list_tree", {
      repo: "mona/kiosk",
      path: "src",
      limit: 10,
    });
    const r = await callTool(w, w.accounts.person.token, "log", {
      repo: "mona/kiosk",
      path: "src",
      limit: 5,
    });
    await callTool(w, w.accounts.person.token, "log", {
      repo: "mona/kiosk",
      after: "a".repeat(40),
    });
    expect(code(w).map((s) => [s.path, at(s.body, "params")])).toEqual([
      ["/code/tree", { path: "src", recursive: false, limit: 10 }],
      ["/code/history", { path: "src", limit: 5 }],
      ["/code/log", { limit: 30, after: "a".repeat(40) }],
    ]);
    expect(at(r.body, "result", "structuredContent", "cursor")).toBe("k2");
    const over = await callTool(w, w.accounts.person.token, "list_tree", {
      repo: "mona/kiosk",
      limit: 2001,
    });
    expect(at(over.body, "result", "isError")).toBe(true);
  });

  it("log with mods reads how the repository's mods ran, a page at a time, on the caller's own seal", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const r = await callTool(w, w.accounts.person.token, "log", {
      repo: "mona/kiosk",
      mods: true,
      limit: 1,
      after: "42",
    });
    expect(code(w)).toEqual([]);
    expect(await refusedOf("log", w.repoCalls())).toEqual({
      refused: [],
      checked: new Set(["repo"]),
    });
    const got = at(r.body, "result", "structuredContent");
    expect(got).toMatchObject({
      runs: [
        {
          id: 41,
          hook: "triage",
          outcome: "threw",
          message: "e.label is undefined",
          start_refused: false,
        },
      ],
      after: "41",
    });
    expect(String(at(got, "page"))).toMatch(/\/mona\/kiosk\/mods$/);
    const both = await callTool(w, w.accounts.person.token, "log", {
      repo: "mona/kiosk",
      mods: true,
      path: "src",
    });
    expect(at(both.body, "result", "isError")).toBe(true);
  });

  it("try_mod says what a mod would do, as REST's route does, and passes on what was asked", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const asked = {
      file: "weekly.ts",
      code: "export function register(on) {}",
      hook: "weekly",
      on: { schedule: true },
    };
    const r = await callTool(w, w.accounts.agent.token, "try_mod", {
      repo: "mona/kiosk",
      ...asked,
    });
    const [call] = w.repoCalls().filter((c) => c.to === "repo");
    expect([call?.method, call?.path]).toEqual(["POST", "/push-hooks/try"]);
    expect(call?.body).toEqual(asked);
    expect(at(r.body, "result", "structuredContent")).toMatchObject({
      hooks: [
        {
          hook: "mod/weekly",
          ran: true,
          comments: [{ body: "Three are open.", refused: null }],
        },
      ],
    });
    // Left out, as most of the answer, until it's asked for.
    const payloadOf = (body: unknown) =>
      at(body, "result", "structuredContent", "payload");
    expect(payloadOf(r.body)).toBeUndefined();
    const whole = await callTool(w, w.accounts.agent.token, "try_mod", {
      repo: "mona/kiosk",
      ...asked,
      with_payload: true,
    });
    expect(payloadOf(whole.body)).toMatchObject({ event: "schedule" });
  });

  it("compare and pull_files cut long patches at 8,000 characters and drop highlighting", async () => {
    const w = fakeWorld({ reads: answerFor, repo: repoAnswer });
    const c = await callTool(w, w.accounts.person.token, "compare", {
      repo: "mona/kiosk",
      base: "main",
      head: "fix",
    });
    const [file] = arrayAt(at(c.body, "result", "structuredContent", "files"));
    expect(at(file, "patchCut")).toBe(true);
    expect(String(at(file, "patch"))).toHaveLength(
      8000 + "\n… (cut at 8000 characters)".length,
    );
    expect(at(file, "hl")).toBeUndefined();
    // Two heads of a pull request, and the branch it goes into.
    await callTool(w, w.accounts.person.token, "compare", {
      repo: "mona/kiosk",
      base: BASE,
      head: HEAD,
      onto: "main",
    });
    expect(at(code(w).at(-1), "body", "params")).toMatchObject({
      base: BASE,
      head: HEAD,
      onto: "main",
    });
    // And the one it went into as it was read.
    await callTool(w, w.accounts.person.token, "compare", {
      repo: "mona/kiosk",
      base: HEAD,
      head: HEAD,
      onto: "main",
      was_onto: BASE,
    });
    expect(at(code(w).at(-1), "body", "params")).toMatchObject({
      onto: "main",
      wasOnto: BASE,
    });
    const p = await callTool(w, w.accounts.person.token, "pull_files", {
      repo: "mona/kiosk",
      number: 7,
    });
    const diff = code(w).at(-1);
    if (diff === undefined) throw new Error("no diff read");
    // The pull's head and base, on its page (a fork's head reads), signed for the code surface.
    expect(diff.body).toEqual({
      repo: { owner: "mona", name: "kiosk" },
      params: { base: BASE, head: HEAD, page: 1, perPage: 30 },
      pull: 7,
    });
    expect(await claimAt(diff, "repo")).toMatchObject({ purpose: "code" });
    expect(at(p.body, "result", "structuredContent", "more")).toBe(false);
  });

  it("search refuses a query naming its own repository before any read, and caps the matches", async () => {
    const w = fakeWorld({ reads: answerFor });
    const refused = await callTool(w, w.accounts.person.token, "search", {
      repo: "mona/kiosk",
      query: "secret repo:mona/other",
    });
    expect(at(refused.body, "result", "isError")).toBe(true);
    expect(code(w)).toEqual([]);
    const r = await callTool(w, w.accounts.person.token, "search", {
      repo: "mona/kiosk",
      query: "kiosk",
    });
    const out = at(r.body, "result", "structuredContent");
    const [item] = arrayAt(at(out, "items"));
    const matches = arrayAt(at(item, "matches"));
    expect(matches).toHaveLength(5);
    expect(String(at(matches[0], "fragment"))).toHaveLength(300);
    expect(at(out, "matches_truncated")).toBe(true);
  });

  it("search with no repository finds pages in every wiki the caller reads, and reads nothing for what it can't apply", async () => {
    const asked: URLSearchParams[] = [];
    const w = fakeWorld({
      repos: [],
      repo: repoAnswer,
      reads: (s) => {
        if (!s.path.startsWith("/reads/wikis?")) return answerFor(s);
        asked.push(new URL("http://x" + s.path).searchParams);
        return {
          status: 200,
          body: {
            pages: [
              {
                repoId: 1,
                ownerId: 101,
                ownerLogin: "mona",
                repoName: "kiosk",
                visibility: "private",
                name: "Release-Process",
                path: "ops/Release-Process.md",
                title: "Release Process",
                titleRanges: [],
                lines: [
                  {
                    text: "Ship the kiosk",
                    ranges: [[9, 14]],
                    before: false,
                    after: false,
                  },
                ],
                updatedAt: null,
                updatedBy: null,
              },
            ],
            more: true,
          },
        };
      },
    });
    const ask = async (query: string, more = {}) =>
      (await callTool(w, w.accounts.person.token, "search", { query, ...more }))
        .body;
    const out = at(
      await ask("kiosk in:title user:mona", { page: 2 }),
      "result",
      "structuredContent",
    );
    expect(Object.fromEntries(asked[0] ?? [])).toEqual({
      q: "kiosk",
      in: "title",
      owner: "mona",
      page: "2",
      perPage: "10",
    });
    const [page] = arrayAt(at(out, "pages"));
    expect(page).toMatchObject({
      repo: "mona/kiosk.wiki",
      path: "ops/Release-Process.md",
      matches: [{ fragment: "Ship the kiosk", ranges: [[9, 14]] }],
    });
    expect(at(page, "page")).toMatch(/\/mona\/kiosk\/wiki\/Release-Process$/);
    expect(at(out, "next_page")).toBe(3);
    for (const [query, more] of [
      ["kiosk path:docs/", {}],
      ["kiosk", { page: 11 }],
    ] as const)
      expect(at(await ask(query, more), "result", "isError")).toBe(true);
    expect(asked).toHaveLength(1);
  });

  it("search has the wiki's pages beside the files, from its own index, read as the caller; with no wiki, or one unread, the files still answer", async () => {
    const WIKI = { id: 503, owner_id: 101, name: "kiosk.wiki" };
    const found = {
      state: "behind",
      truncated: false,
      total: 7,
      pages: [
        {
          name: "Release-Process",
          path: "ops/Release-Process.md",
          blob: "e".repeat(40),
          title: "Release Process",
          titleRanges: [],
          lines: [
            {
              line: 3,
              text: "Ship the kiosk",
              ranges: [[9, 14]],
              before: false,
              after: false,
            },
          ],
          score: 2,
        },
      ],
    };
    const world = (wiki: Answer | null) =>
      fakeWorld({
        repos: wiki === null ? [] : [WIKI],
        reads: answerFor,
        repo: (s) =>
          s.path.startsWith("/wiki/search") && wiki !== null
            ? wiki
            : repoAnswer(s),
      });
    const ask = async (
      w: ReturnType<typeof fakeWorld>,
      more: Readonly<Record<string, unknown>> = {},
    ) =>
      at(
        (
          await callTool(w, w.accounts.person.token, "search", {
            repo: "mona/kiosk",
            query: "kiosk OR booth path:docs/ /ki.sk/",
            ...more,
          })
        ).body,
        "result",
        "structuredContent",
      );
    const w = world({ status: 200, body: found });
    const out = await ask(w);
    expect(arrayAt(at(out, "items"))).toHaveLength(1);
    expect(at(out, "wiki")).toMatchObject({
      repo: "mona/kiosk.wiki",
      total_count: 7,
      index_behind: true,
    });
    const [page] = arrayAt(at(out, "wiki", "pages"));
    expect(page).toMatchObject({
      name: "Release-Process",
      path: "ops/Release-Process.md",
      matches: [{ line: 3, fragment: "Ship the kiosk", ranges: [[9, 14]] }],
    });
    expect(String(at(page, "page"))).toMatch(
      /\/mona\/kiosk\/wiki\/Release-Process$/,
    );
    const asked = w.repoCalls().find((s) => s.path.startsWith("/wiki/search"));
    // The wiki's own object, asked for the words alone: a code search's qualifiers and regexes aren't its.
    expect(asked?.name).toBe(`r${String(WIKI.id)}`);
    expect(
      new URL("http://x" + (asked?.path ?? "")).searchParams.get("q"),
    ).toBe("kiosk OR booth");
    // A later page is the files' alone, and so is a query of nothing but qualifiers.
    expect(at(await ask(w, { page: 2 }), "wiki")).toBeUndefined();
    expect(at(await ask(w, { query: "path:docs/" }), "wiki")).toBeUndefined();

    for (const [why, wiki] of [
      ["no wiki", null],
      [
        "can't read it",
        { status: 404, body: { type: "not-found", message: "Not Found" } },
      ],
      [
        "nothing found",
        {
          status: 200,
          body: { ...found, state: "current", total: 0, pages: [] },
        },
      ],
    ] as const) {
      const none = await ask(world(wiki));
      expect(at(none, "wiki"), why).toBeUndefined();
      expect(arrayAt(at(none, "items"))).toHaveLength(1);
    }
    const down = await ask(world({ status: 503, body: {} }));
    expect(at(down, "wiki")).toEqual({ repo: "mona/kiosk.wiki", unread: true });
    expect(arrayAt(at(down, "items"))).toHaveLength(1);

    // On the wiki's own repository, its index answers alone, page by page: no code search.
    const own = world({ status: 200, body: found });
    const wiki = at(
      (
        await callTool(own, own.accounts.person.token, "search", {
          repo: "mona/kiosk.wiki",
          query: "kiosk path:docs/",
          page: 2,
          per_page: 100,
        })
      ).body,
      "result",
      "structuredContent",
    );
    expect(wiki).toMatchObject({
      total_count: 7,
      incomplete_results: true,
      index_behind: true,
    });
    expect(at(wiki, "items")).toBeUndefined();
    expect(at(arrayAt(at(wiki, "pages"))[0], "name")).toBe("Release-Process");
    expect(String(at(wiki, "page"))).toMatch(
      /\/mona\/kiosk\/search\?q=kiosk&type=wiki&page=2$/,
    );
    const paged = own
      .repoCalls()
      .find((s) => s.path.startsWith("/wiki/search"));
    const params = new URL("http://x" + (paged?.path ?? "")).searchParams;
    expect([
      params.get("q"),
      params.get("page"),
      params.get("per_page"),
    ]).toEqual(["kiosk", "2", "50"]);
    expect(own.repoCalls().some((s) => s.path.startsWith("/code/"))).toBe(
      false,
    );
    // Not a wiki the caller reads: not found, as the repository's would be.
    const hidden = world({
      status: 404,
      body: { type: "not-found", message: "Not Found" },
    });
    const refused = await callTool(
      hidden,
      hidden.accounts.person.token,
      "search",
      {
        repo: "mona/kiosk.wiki",
        query: "kiosk",
      },
    );
    expect(at(refused.body, "result", "isError")).toBe(true);
  });
});

/** `v` as an array; [] when it isn't one. */

describe("commit_files", () => {
  it("commits as the caller on the Repo, its edits as sent, and links the commit", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const r = await callTool(w, w.accounts.agent.token, "commit_files", {
      repo: "mona/kiosk",
      branch: "notes",
      message: "Note",
      edits: [
        { path: "a.md", content: "hi", base: HEAD },
        {
          path: "b.bin",
          content_base64: btoa("\u0000\u0001"),
          mode: "100755",
          base: null,
        },
        { path: "c.md", delete: true, base: HEAD },
      ],
    });
    const sent = w.repoCalls().filter((s) => s.to === "repo");
    expect(sent.map((s) => [s.name, s.method, s.path])).toEqual([
      ["r501", "POST", "/commits"],
    ]);
    expect(sent[0]?.body).toEqual({
      branch: "notes",
      message: "Note",
      edits: [
        { path: "a.md", content: "hi", base: HEAD },
        {
          path: "b.bin",
          contentBase64: btoa("\u0000\u0001"),
          base: null,
          mode: 0o100755,
        },
        { path: "c.md", delete: true, base: HEAD },
      ],
      // Its answer says which starts a mod names would be refused.
      starts: true,
    });
    const out = at(r.body, "result", "structuredContent");
    expect(at(out, "commit")).toBe("c".repeat(40));
    expect(at(out, "page")).toMatch(/\/mona\/kiosk\/commit\/c{40}$/);
  });

  it("refuses before sending: no expect and an edit without its base, two contents, a bad base", async () => {
    for (const edits of [
      [{ path: "a.md", content: "hi" }],
      [{ path: "a.md", content: "hi", delete: true, base: null }],
      [{ path: "a.md", content: "hi", base: "nope" }],
      [{ path: "a.md", content_base64: "%%%", base: null }],
    ]) {
      const w = fakeWorld({ repo: repoAnswer });
      const r = await callTool(w, w.accounts.agent.token, "commit_files", {
        repo: "mona/kiosk",
        message: "Note",
        edits,
      });
      expect(at(r.body, "result", "isError"), JSON.stringify(edits)).toBe(true);
      expect(w.repoCalls().filter((s) => s.to === "repo")).toEqual([]);
    }
  });
});

describe("archived refs", () => {
  const AT = Date.UTC(2026, 11, 16, 20);
  const kept = (seq: number): Refs.KeptVal => ({
    seq,
    ref: "refs/heads/scratch",
    oid: HEAD,
    peeled: null,
    at: AT,
    expiresAt: AT + 86_400_000,
    reason: "force_push",
    by: null,
    kind: "user",
  });

  it("lists every one kept for a ref, named as REST names them, with the next page", async () => {
    const w = fakeWorld({
      repo: (s) =>
        s.path.startsWith("/refs/kept")
          ? {
              status: 200,
              body: {
                items: [kept(9), kept(7)],
                next: "7",
              } satisfies Repo.Page<Refs.KeptVal>,
            }
          : repoAnswer(s),
    });
    const r = await callTool(w, w.accounts.agent.token, "archived_refs", {
      repo: "mona/kiosk",
      ref: "refs/heads/scratch",
    });
    const sent = w.repoCalls().filter((s) => s.to === "repo");
    expect(sent.map((s) => [s.method, s.path])).toEqual([
      ["GET", "/refs/kept?ref=refs%2Fheads%2Fscratch&limit=30"],
    ]);
    const out = at(r.body, "result", "structuredContent");
    expect(at(out, "next")).toBe(7);
    expect(JSON.stringify(at(out, "archived"))).toContain(
      "refs/archive/heads/scratch/20261216T200000Z-9",
    );
  });

  it("removes one by its name, and passes on the Repo's refusal of a caller without administration", async () => {
    const name = "refs/archive/heads/scratch/20261216T200000Z-7";
    for (const [status, refused] of [
      [202, false],
      [403, true],
    ] as const) {
      const w = fakeWorld({
        repo: (s) =>
          s.method === "DELETE" && s.path.startsWith("/refs/kept/")
            ? status === 202
              ? { status, body: { removed: 1 } satisfies Refs.KeptRemoved }
              : {
                  status,
                  body: {
                    type: "forbidden",
                    message: "Only an administrator removes kept tips",
                  },
                }
            : repoAnswer(s),
      });
      const r = await callTool(w, w.accounts.agent.token, "remove_archived", {
        repo: "mona/kiosk",
        archive: name,
      });
      const sent = repoWork(w);
      expect(sent.map((s) => [s.method, s.path])).toEqual([
        ["DELETE", "/refs/kept/7?name=" + encodeURIComponent(name)],
      ]);
      expect(at(r.body, "result", "isError") === true).toBe(refused);
    }
  });

  it("takes a wiki, owner/name.wiki, as it takes a repository: the wiki's own object is asked", async () => {
    const name = "refs/archive/heads/scratch/20261216T200000Z-7";
    const calls = [
      ["archived_refs", {}, "GET /refs/kept?limit=30"],
      [
        "remove_archived",
        { archive: name },
        "DELETE /refs/kept/7?name=" + encodeURIComponent(name),
      ],
    ] as const;
    for (const [tool, args, asked] of calls) {
      const w = fakeWorld({
        repos: [{ id: 503, owner_id: 101, name: "kiosk.wiki" }],
        repo: (s) =>
          s.method === "DELETE"
            ? {
                status: 202,
                body: { removed: 1 } satisfies Refs.KeptRemoved,
              }
            : {
                status: 200,
                body: {
                  items: [kept(7)],
                  next: null,
                } satisfies Repo.Page<Refs.KeptVal>,
              },
      });
      const r = await callTool(w, w.accounts.agent.token, tool, {
        repo: "mona/kiosk.wiki",
        ...args,
      });
      expect(at(r.body, "result", "isError") === true).toBe(false);
      expect(repoWork(w).map((s) => [s.name, s.method + " " + s.path])).toEqual(
        [["r503", asked]],
      );
    }
  });

  it("refuses a name that isn't a kept tip's before sending", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const r = await callTool(w, w.accounts.agent.token, "remove_archived", {
      repo: "mona/kiosk",
      archive: "refs/heads/scratch",
    });
    expect(at(r.body, "result", "isError")).toBe(true);
    expect(w.repoCalls().filter((s) => s.to === "repo")).toEqual([]);
  });
});

describe("commit_files' replace", () => {
  const OID = "b".repeat(40);
  /** A world whose code read answers `files` (path → text) at blob OID; others aren't there. */
  const world = (files: Readonly<Record<string, string>>) =>
    fakeWorld({
      repo: repoAnswer,
      reads: (s) => ({
        status: 200,
        body: {
          ok: true,
          value: {
            files: [at(s.body, "params", "paths")]
              .flat()
              .filter((p): p is string => typeof p === "string")
              .map((path) =>
                files[path] === undefined
                  ? { path, oid: null }
                  : { path, oid: OID, text: files[path] },
              ),
          },
        } satisfies CodeAnswered<CodeActions["blobs"]["answer"]>,
      }),
    });
  const commit = (
    w: ReturnType<typeof fakeWorld>,
    edits: readonly unknown[],
    more: Readonly<Record<string, unknown>> = {},
  ) =>
    callTool(w, w.accounts.agent.token, "commit_files", {
      repo: "mona/kiosk",
      message: "Fix",
      edits,
      ...more,
    });

  it("reads every file it changes in one read at the branch, and commits the result on that blob", async () => {
    const w = world({ "a.ts": "let x = 1;\nlet y = 2;\n", "b.md": "old" });
    const r = await commit(
      w,
      [
        {
          path: "a.ts",
          replace: [
            { old: "x = 1", new: "x = 10" },
            { old: "y = 2", new: "y = 20" },
          ],
        },
        { path: "b.md", replace: [{ old: "old", new: "new" }] },
        { path: "c.md", content: "whole", base: null },
      ],
      { branch: "fix" },
    );
    expect(at(r.body, "result", "isError")).toBeUndefined();
    const reads = w.repoCalls().filter((s) => s.to === "reads");
    expect(reads.map((s) => [s.path, at(s.body, "params")])).toEqual([
      ["/code/blobs", { commit: "fix", paths: ["a.ts", "b.md"] }],
    ]);
    const [read] = reads;
    if (read === undefined) throw new Error("no code read");
    expect(await claimAt(read, "repo")).toMatchObject({ purpose: "code" });
    const sent = w.repoCalls().filter((s) => s.to === "repo");
    expect(sent[0]?.body).toEqual({
      branch: "fix",
      message: "Fix",
      edits: [
        { path: "a.ts", content: "let x = 10;\nlet y = 20;\n", base: OID },
        { path: "b.md", content: "new", base: OID },
        { path: "c.md", content: "whole", base: null },
      ],
      // Its answer says which starts a mod names would be refused.
      starts: true,
    });
  });

  it("refuses, writing nothing: an old text that's missing or there twice, a file that isn't, a base it moved on from", async () => {
    for (const [edit, said] of [
      [
        { path: "a.ts", replace: [{ old: "nope", new: "" }] },
        /isn't in the file/,
      ],
      [{ path: "a.ts", replace: [{ old: "x", new: "z" }] }, /more than once/],
      [
        { path: "gone.ts", replace: [{ old: "x", new: "z" }] },
        /no file at gone.ts/,
      ],
      [
        {
          path: "a.ts",
          base: "e".repeat(40),
          replace: [{ old: "x = 1", new: "" }],
        },
        /changed since you read it/,
      ],
    ] as const) {
      const w = world({ "a.ts": "let x = 1; x;" });
      const r = await commit(w, [edit]);
      expect(at(r.body, "result", "isError"), JSON.stringify(edit)).toBe(true);
      expect(JSON.stringify(at(r.body, "result", "content"))).toMatch(said);
      expect(repoWork(w)).toEqual([]);
    }
    // A file the engine couldn't read as UTF-8 comes with U+FFFD for its bytes: written back, they'd
    // be lost, so it takes its content instead.
    const lossy = world({ "latin.txt": "caf\uFFFD x" });
    const said = await commit(lossy, [
      { path: "latin.txt", replace: [{ old: "x", new: "y" }] },
    ]);
    expect(JSON.stringify(at(said.body, "result", "content"))).toMatch(
      /send its content/,
    );
    expect(repoWork(lossy)).toEqual([]);
    // A replace with content too, or none at all, is refused before any read.
    const w = world({});
    for (const edit of [
      { path: "a.ts", content: "x", replace: [{ old: "a", new: "b" }] },
      { path: "a.ts", replace: [] },
      { path: "a.ts", replace: [{ old: "", new: "b" }] },
    ])
      expect(at((await commit(w, [edit])).body, "result", "isError")).toBe(
        true,
      );
    expect(w.repoCalls()).toEqual([]);
  });
});

describe("delete_repository", () => {
  it("asks for the delete of what the agent made itself, and says why not in the repository's words", async () => {
    for (const refused of [false, true]) {
      const w = fakeWorld({
        repo: (s) =>
          s.method !== "DELETE"
            ? repoAnswer(s)
            : refused
              ? {
                  status: 403,
                  body: { type: "forbidden", message: "Only what it made" },
                }
              : { status: 204, body: null },
      });
      const r = await callTool(w, w.accounts.agent.token, "delete_repository", {
        repo: "mona/kiosk",
      });
      expect(repoWork(w).map((s) => [s.method, s.path])).toEqual([
        ["DELETE", "/own"],
      ]);
      expect(at(r.body, "result", "isError") === true).toBe(refused);
      expect(JSON.stringify(r.body)).toContain(
        refused ? "Only what it made" : "restore it for 90 days",
      );
    }
  });
});

describe("create_repository", () => {
  it("makes it under the caller's home, an agent's owner's, or a named account, and answers how to start", async () => {
    const w = fakeWorld({ reads: answerFor });
    const made = (token: string, args: Record<string, unknown>) =>
      callTool(w, token, "create_repository", args);
    const sentRepos = () =>
      w.sent
        .filter((c) => c.to === "reads" && c.path === "/repos")
        .map((c) => c.body);
    // A person's own, private unless asked: no directory read.
    const mine = await made(w.accounts.person.token, { name: "atlas" });
    const out = at(mine.body, "result", "structuredContent");
    expect([at(out, "full_name"), at(out, "visibility")]).toEqual([
      "mona/atlas",
      "private",
    ]);
    expect(at(out, "clone_url")).toMatch(/\/mona\/atlas\.git$/);
    expect(JSON.stringify(at(out, "first_steps"))).toContain("commit_files");
    // An agent's goes to its owner, with the purpose REST's create carries.
    await made(w.accounts.agent.token, {
      name: "notes",
      visibility: "public",
      description: "Notes",
    });
    // A named account: found in the directory; who may make it there is the service's to judge.
    const theirs = await made(w.accounts.person.token, {
      name: "atlas",
      owner: "hubot",
    });
    expect(at(theirs.body, "result", "structuredContent", "full_name")).toBe(
      "hubot/atlas",
    );
    expect(sentRepos()).toEqual([
      { owner: { id: 101 }, name: "atlas", visibility: "private" },
      {
        owner: { id: 101 },
        name: "notes",
        visibility: "public",
        description: "Notes",
      },
      { owner: { id: 102 }, name: "atlas", visibility: "private" },
    ]);
    // Refused before any call: a bad name, a bad visibility, an owner nobody has.
    for (const args of [
      { name: "a b" },
      { name: ".." },
      { name: "x", visibility: "internal" },
      { name: "x", owner: "nobody-here" },
      { name: "x", license: "wtfpl-9" },
      { name: "x", gitignore: "node" },
      { name: "x", template: "nobody-here/kit" },
      { name: "x", template: "mona/kiosk", license: "mit" },
      { name: "x", every_branch: true },
    ])
      expect(
        at(
          (await made(w.accounts.person.token, args)).body,
          "result",
          "isError",
        ),
        JSON.stringify(args),
      ).toBe(true);
    expect(sentRepos()).toHaveLength(3);
    // A template's files, found by its name in the directory; the copy is repo's.
    const kit = await made(w.accounts.person.token, {
      name: "stand",
      template: "mona/kiosk",
      every_branch: true,
    });
    expect(
      JSON.stringify(
        at(kit.body, "result", "structuredContent", "first_steps"),
      ),
    ).toContain("on their way from mona/kiosk");
    expect(sentRepos().at(-1)).toMatchObject({
      name: "stand",
      template: { name: "mona/kiosk", everyBranch: true },
    });
  });

  it("gives it a first commit of what was asked for, as the caller", async () => {
    const w = fakeWorld({
      reads: answerFor,
      repo: (c) =>
        c.path === "/commits" ? { status: 200, body: {} } : repoAnswer(c),
    });
    const r = await callTool(w, w.accounts.person.token, "create_repository", {
      name: "atlas",
      readme: true,
      license: "apache-2.0",
      gitignore: "Rust",
    });
    expect(
      JSON.stringify(at(r.body, "result", "structuredContent", "first_steps")),
    ).toContain("It has its first commit");
    const commits = w
      .repoCalls()
      .filter((c) => c.to === "repo" && c.path === "/commits");
    expect(commits.map((c) => at(c.body, "edits"))).toEqual([
      [
        expect.objectContaining({ path: ".gitignore", base: null }),
        expect.objectContaining({ path: "LICENSE", base: null }),
        { path: "README.md", content: "# atlas\n", base: null },
      ],
    ]);
  });

  it("copies a public project from GitHub into it, and makes nothing where GitHub shows none", async () => {
    const asks = (found: boolean) => {
      const w = fakeWorld({
        repo: (s) =>
          s.path === "/github-import"
            ? { status: 202, body: {} }
            : repoAnswer(s),
        reads: (s) =>
          s.path !== "/github-look"
            ? answerFor(s)
            : found
              ? {
                  status: 200,
                  body: {
                    repository: "octo/atlas",
                    private: false,
                    bytes: 1000,
                    description: "",
                  },
                }
              : {
                  status: 422,
                  body: { type: "github-not-found", message: "No such" },
                },
      });
      const made = callTool(w, w.accounts.agent.token, "create_repository", {
        name: "atlas",
        from_github: "octo/atlas",
      });
      return { w, made };
    };
    const { w, made } = asks(true);
    const out = at((await made).body, "result", "structuredContent");
    expect(JSON.stringify(at(out, "first_steps"))).toContain(
      "octo/atlas is being copied here",
    );
    expect(
      w.sent
        .filter((c) => c.method === "POST" && c.path === "/github-import")
        .map((c) => c.body),
    ).toEqual([{ repository: "octo/atlas" }]);
    const none = asks(false);
    expect(at((await none.made).body, "result", "isError")).toBe(true);
    expect(none.w.sent.filter((c) => c.path === "/repos")).toEqual([]);
  });
});

describe("promote, overlaps, session", () => {
  const repoSent = (w: ReturnType<typeof fakeWorld>) =>
    w.repoCalls().filter((c) => c.to === "repo");

  it("promote takes an issue by number in one write", async () => {
    const promoted = async (number: unknown) => {
      const w = fakeWorld({ repo: repoAnswer });
      const r = await callTool(w, w.accounts.agent.token, "promote", {
        repo: "mona/kiosk",
        number,
        item: "Do it",
        markdown: "For @mona",
      });
      return {
        sent: repoSent(w).map((c) => [c.method, c.path, c.body]),
        result: at(r.body, "result"),
      };
    };
    const body = { item: "Do it", body: "For @mona", mentions: [101] };
    const { sent, result } = await promoted(7);
    expect(sent).toEqual([["POST", "/issues/7/promote", body]]);
    expect(at(result, "structuredContent")).toMatchObject({
      number: 12,
      subject: "issue:12",
    });
    expect(at(result, "structuredContent", "page")).toMatch(
      /\/mona\/kiosk\/issues\/12$/,
    );
    expect(at(result, "structuredContent", "parent")).toBe(7);
    const full = at((await promoted(9)).result, "structuredContent");
    expect([
      at(full, "number"),
      at(full, "parent"),
      at(full, "parent_refused"),
    ]).toEqual([14, null, "#9 has 100 sub-issues, the most an issue can have"]);
    const bad = await promoted("issue:7");
    expect([at(bad.result, "isError"), bad.sent]).toEqual([true, []]);
  });

  it("overlaps names who pushed, and needs a ref or a path", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const r = await callTool(w, w.accounts.person.token, "overlaps", {
      repo: "mona/kiosk",
      path: "src/a.ts",
    });
    expect(repoSent(w).map((c) => c.path)).toEqual([
      "/overlaps?path=src%2Fa.ts",
    ]);
    const out = at(r.body, "result", "structuredContent");
    expect(at(out, "truncated")).toBe(true);
    // Older branches weren't compared, and it says so.
    expect(at(out, "note")).toContain("older ones, which weren't compared");
    expect(arrayAt(at(out, "overlaps"))[0]).toMatchObject({
      agent: "mona/scout",
      owner: "mona",
      pull: 9,
    });
    const none = await callTool(w, w.accounts.person.token, "overlaps", {
      repo: "mona/kiosk",
    });
    expect(at(none.body, "result", "isError")).toBe(true);
  });

  it("session reads the caller's on the Account, with its goal issue's title", async () => {
    const w = fakeWorld({ repo: repoAnswer, account: accountAnswer });
    const r = await callTool(w, w.accounts.agent.token, "session", {});
    const s = at(r.body, "result", "structuredContent", "session");
    expect(at(s, "id")).toBe(SCOUT_SESSION.id);
    expect(at(s, "goal", "number")).toBe(7);
    expect(typeof at(s, "goal", "title")).toBe("string");
    // Whose it is, for the goal check: a person's never asks.
    expect(at(r.body, "result", "structuredContent", "agent")).toBe(true);
    const person = await callTool(w, w.accounts.person.token, "session", {});
    expect(at(person.body, "result", "structuredContent", "agent")).toBe(false);
    expect(
      w.repoCalls().some((c) => c.path === "/session" && c.method === "GET"),
    ).toBe(true);
  });
});

describe("a connected chat's record", () => {
  it("record makes the agents' read of each kind, and no other", async () => {
    const reads: Readonly<Record<string, Tool["name"]>> = {
      file: "read_file",
      tree: "list_tree",
      history: "log",
      diff: "compare",
    };
    for (const [read, agents] of Object.entries(reads)) {
      const w = fakeWorld({ repo: repoAnswer, reads: answerFor });
      const args = VALID_ARGS[agents] ?? {};
      const r = await callTool(w, w.accounts.connector.token, "record", {
        ...args,
        read,
      });
      const same = await callTool(w, w.accounts.person.token, agents, args);
      expect(at(r.body, "result", "isError"), read).toBeUndefined();
      expect(at(r.body, "result", "structuredContent"), read).toEqual(
        at(same.body, "result", "structuredContent"),
      );
    }
    const w = fakeWorld({ repo: repoAnswer });
    for (const read of ["blame", "constructor"]) {
      const bad = await callTool(w, w.accounts.connector.token, "record", {
        repo: "mona/kiosk",
        read,
      });
      expect(at(bad.body, "result", "isError"), read).toBe(true);
    }
    expect(w.repoCalls()).toEqual([]);
  });
});

describe("the open view", () => {
  it("lists review requests and goals closed, newest first", async () => {
    const w = fakeWorld({
      repo: repoAnswer,
      reads: answerFor,
      inbox: answerFor,
    });
    const token = w.accounts.connector.token;
    const init = await rpc(w, {
      token,
      method: "initialize",
      modern: false,
      params: {
        protocolVersion: "2025-06-18",
        clientInfo: { name: "x" },
        capabilities: { "io.modelcontextprotocol/ui": {} },
      },
    });
    const id = String(init.headers.get("mcp-session-id"));
    const r = await callTool(
      w,
      token,
      "show_open",
      {},
      { modern: false, sessionId: id },
    );
    const items = arrayAt(at(r.body, "result", "structuredContent", "items"));
    expect(items.map((i) => [at(i, "kind"), at(i, "title")])).toEqual([
      ["review", "Fix"],
      ["mention", "Which font?"],
      ["goal_done", "Ship 1.0"],
    ]);
    expect(at(items[0], "author")).toBe("mona/scout");
    expect(at(items[0], "binding")).toBeUndefined();
    expect((await refusedOf("the open view", w.repoCalls())).refused).toEqual(
      [],
    );
  });
});

function arrayAt(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

// ---- a database Project (projects-tools.ts) ----

const P_PERSON = { id: PERSON.id, login: "mona", type: "User" } as const;
const P_PROJECT: Projects.ProjectVal = {
  id: 7,
  ownerId: 101,
  ownerLogin: "mona",
  ownerType: "User",
  number: 1,
  title: "Launch",
  shortDescription: null,
  readme: null,
  public: false,
  closedAt: null,
  template: false,
  status: null,
  creator: P_PERSON,
  baseRole: "none",
  createdAt: 1,
  updatedAt: 1,
};
const P_FIELD = (
  fieldId: number,
  name: string,
  dataType: Projects.FieldVal["dataType"],
  options: Projects.FieldVal["options"] = [],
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
const P_FIELDS: readonly Projects.FieldVal[] = [
  P_FIELD(1, "Title", "TITLE"),
  P_FIELD(2, "Status", "SINGLE_SELECT", [
    { id: "o1", name: "Todo", color: "GRAY", description: "" },
    { id: "o2", name: "Done", color: "GREEN", description: "" },
  ]),
  P_FIELD(3, "Points", "NUMBER"),
];
const P_VIEW: Projects.ViewVal = {
  viewId: 1,
  number: 1,
  name: "View 1",
  layout: "table",
  filter: null,
  visibleFields: [1, 2],
  sortBy: [],
  groupBy: [],
  verticalGroupBy: [],
  sliceBy: null,
  fieldSums: { fields: [], count: false },
  roadmap: { startField: null, targetField: null, zoom: "month", markers: [] },
  columns: { limits: {}, hidden: [] },
  position: 1,
  creator: P_PERSON,
  createdAt: 1,
  updatedAt: 1,
};
const P_ITEM: Projects.ItemVal = {
  itemId: 3,
  content: {
    type: "DraftIssue",
    draft: { title: "Plan", body: "", assignees: [] },
  },
  creator: P_PERSON,
  position: 1,
  archivedAt: null,
  createdAt: 1,
  updatedAt: 1,
  movedAt: null,
  values: [{ fieldId: 2, kind: "option", optionId: "o2" }],
};

/** The Project's routes as the fakes answer them: its views, a page of items, an item written. */
function projectAnswer(s: Sent): Answer {
  const framed = { project: P_PROJECT, fields: P_FIELDS };
  if (s.method === "GET" && s.path === "/")
    return {
      status: 200,
      body: {
        project: P_PROJECT,
        role: "admin",
        items: 1,
        fields: P_FIELDS.length,
        fieldVals: P_FIELDS,
      } satisfies Projects.ProjectView,
    };
  if (s.path === "/views")
    return {
      status: 200,
      body: { ...framed, views: [P_VIEW] } satisfies Projects.FramedViews,
    };
  if (/^\/views\/\d+\/items/.test(s.path))
    return {
      status: 200,
      body: {
        ...framed,
        page: { rows: [P_ITEM], total: 1, after: null },
        unasked: false,
        counted: true,
        view: P_VIEW,
        views: [P_VIEW],
      } satisfies Projects.FramedViewItems,
    };
  if (s.path.startsWith("/archive"))
    return {
      status: 200,
      body: {
        ...framed,
        role: "write",
        unasked: false,
        page: { rows: [{ ...P_ITEM, archivedAt: 2 }], total: 4, after: "a1" },
      } satisfies Projects.FramedArchive,
    };
  if (s.path.startsWith("/status-updates")) {
    const update: Projects.StatusUpdateVal = {
      id: 4,
      status: "AT_RISK",
      startDate: null,
      targetDate: "2027-01-15",
      body: "The ferry slip is late.",
      creator: P_PERSON,
      createdAt: 1_797_000_000_000,
      updatedAt: 1_797_000_000_000,
    };
    return s.method === "GET"
      ? {
          status: 200,
          body: {
            project: P_PROJECT,
            role: "write",
            updates: [update],
            total: 3,
            after: "4",
          } satisfies Projects.FramedStatusUpdates,
        }
      : { status: s.method === "POST" ? 201 : 200, body: update };
  }
  if (s.path === "/items/batch")
    return {
      status: 201,
      body: {
        ...framed,
        added: [P_ITEM],
        already: [8],
        unreadable: [9],
      } satisfies Projects.FramedItemsAdded,
    };
  if (s.path.startsWith("/views"))
    return {
      status: s.method === "POST" ? 201 : 200,
      body: { ...framed, view: P_VIEW } satisfies Projects.FramedView,
    };
  if (s.path.startsWith("/fields/"))
    return {
      status: 200,
      body: { ...framed, field: P_FIELDS[1] ?? P_FIELDS[0] },
    };
  if (s.path === "/fields") {
    const [field] = P_FIELDS;
    if (field === undefined) throw new Error("no fields to answer");
    return { status: 201, body: { ...framed, field } };
  }
  return {
    status: s.method === "POST" ? 201 : 200,
    body: {
      ...framed,
      item: P_ITEM,
      before: { values: [], after: null },
    },
  };
}

describe("the Projects tools", () => {
  const world = () =>
    fakeWorld({ project: projectAnswer, tenant: tenantAnswer });
  it("project_set_item sends fields and options by the names people see, in one write", async () => {
    const w = world();
    const r = await callTool(w, w.accounts.person.token, "project_set_item", {
      owner: "mona",
      number: 1,
      item: 3,
      values: { status: "done", Points: 3 },
      after: 0,
    });
    expect(at(r.body, "result", "isError")).toBeUndefined();
    const patch = w.sent.find(
      (c) => c.to === "project" && c.method === "PATCH",
    );
    expect(patch?.path).toBe("/items/3");
    expect(at(patch?.body, "named")).toEqual([
      { field: "status", value: "done" },
      { field: "Points", value: 3 },
    ]);
    expect(at(patch?.body, "position")).toEqual({ after: null });
    // No read of the fields first: the Project resolves the names in its write.
    expect(w.sent.filter((c) => c.to === "project").length).toBe(1);
  });

  it("project_archived lists archived items, and project_set_item says how one comes back", async () => {
    const w = world();
    const r = await callTool(w, w.accounts.person.token, "project_archived", {
      owner: "mona",
      number: 1,
      query: "plan",
      limit: 10,
      after: "a0",
    });
    expect(at(r.body, "result", "isError")).toBeUndefined();
    const asked = w.sent.find((c) => c.to === "project");
    expect(asked?.method).toBe("GET");
    expect(asked?.path).toBe("/archive?query=plan&first=10&after=a0&whole=1");
    expect(at(r.body, "result", "structuredContent", "items")).toEqual([
      {
        item: 3,
        type: "draft",
        title: "Plan",
        archived: true,
        values: { Status: "Done" },
      },
    ]);
    expect(at(r.body, "result", "structuredContent", "next")).toBe("a1");
    const archived = await callTool(
      w,
      w.accounts.person.token,
      "project_set_item",
      { owner: "mona", number: 1, item: 3, archived: true },
    );
    expect(String(at(archived.body, "result", "content", 0, "text"))).toContain(
      "until project_set_item with archived false brings it back",
    );
  });

  it("project_view goes on checking the items' owners, and says so rather than answer no items", async () => {
    // The Project is still checking for `checks` calls, then lists its one item.
    const view = async (checks: number) => {
      let calls = 0;
      const w = fakeWorld({
        tenant: tenantAnswer,
        project: (s) => {
          if (!/^\/views\/\d+\/items/.test(s.path)) return projectAnswer(s);
          calls++;
          return calls > checks
            ? projectAnswer(s)
            : {
                status: 200,
                body: {
                  project: P_PROJECT,
                  fields: P_FIELDS,
                  page: { rows: [], total: 0, after: "c" + String(calls) },
                  unasked: true,
                  counted: true,
                  view: P_VIEW,
                  views: [P_VIEW],
                } satisfies Projects.FramedViewItems,
              };
        },
      });
      const r = await callTool(w, w.accounts.person.token, "project_view", {
        owner: "mona",
        number: 1,
      });
      expect(at(r.body, "result", "isError")).toBeUndefined();
      return {
        answer: at(r.body, "result", "structuredContent"),
        said: String(at(r.body, "result", "content", 0, "text")),
        asked: w.sent.filter((c) => c.to === "project").map((c) => c.path),
      };
    };
    const soon = await view(2);
    expect(soon.asked).toEqual([
      "/views/0/items?first=30&whole=1",
      "/views/0/items?first=30&after=c1&whole=1",
      "/views/0/items?first=30&after=c2&whole=1",
    ]);
    expect(soon.answer).toMatchObject({ total: 1, next: null });
    expect(at(soon.answer, "still_checking")).toBeUndefined();
    const later = await view(9);
    expect(later.asked).toHaveLength(3);
    expect(later.answer).toMatchObject({ items: [], total: null, next: "c3" });
    for (const words of [
      String(at(later.answer, "still_checking")),
      later.said,
    ])
      expect(words).toContain("This isn't an empty answer: call again");
  });

  it("project_status_updates lists them, and project_save_status_update posts one or changes what's given", async () => {
    const w = world();
    const as = w.accounts.person.token;
    const listed = await callTool(w, as, "project_status_updates", {
      owner: "mona",
      number: 1,
      limit: 1,
    });
    expect(at(listed.body, "result", "structuredContent")).toMatchObject({
      updates: [
        { update: 4, status: "AT_RISK", target: "2027-01-15", by: "mona" },
      ],
      total: 3,
      next: "4",
    });
    const posted = await callTool(
      w,
      as,
      "project_save_status_update",
      VALID_ARGS["project_save_status_update"] ?? {},
    );
    expect(String(at(posted.body, "result", "content", 0, "text"))).toContain(
      "Posted on Launch.",
    );
    await callTool(w, as, "project_save_status_update", {
      owner: "mona",
      number: 1,
      update: 4,
      status: "ON_TRACK",
      target: null,
    });
    for (const args of [{}, { status: "FINE" }]) {
      const refused = await callTool(w, as, "project_save_status_update", {
        owner: "mona",
        number: 1,
        ...args,
      });
      expect(at(refused.body, "result", "isError")).toBe(true);
    }
    expect(
      w.sent
        .filter((c) => c.to === "project")
        .map((c) => [c.method, c.path, c.body ?? null]),
    ).toEqual([
      ["GET", "/status-updates?first=1", null],
      [
        "POST",
        "/status-updates",
        {
          status: "AT_RISK",
          startDate: null,
          targetDate: "2027-01-15",
          body: "The ferry slip is late.",
        },
      ],
      ["PATCH", "/status-updates/4", { status: "ON_TRACK", targetDate: null }],
    ]);
  });

  it("project_add_item adds several of a repository's issues in one write", async () => {
    const w = world();
    const r = await callTool(w, w.accounts.person.token, "project_add_item", {
      owner: "mona",
      number: 1,
      repo: "mona/kiosk",
      issues: [7, 8, 9],
    });
    expect(at(r.body, "result", "isError")).toBeUndefined();
    const posted = w.sent.filter((c) => c.to === "project");
    expect(posted.map((c) => [c.method, c.path])).toEqual([
      ["POST", "/items/batch"],
    ]);
    expect(at(posted[0]?.body, "numbers")).toEqual([7, 8, 9]);
    expect(at(r.body, "result", "structuredContent", "already")).toEqual([8]);
    expect(at(r.body, "result", "structuredContent", "unreadable")).toEqual([
      9,
    ]);
    for (const wrong of [
      { issues: [] },
      { issues: [7], issue: 7 },
      { issues: Array.from({ length: 51 }, (_, i) => i + 1) },
    ])
      expect(
        at(
          (
            await callTool(w, w.accounts.person.token, "project_add_item", {
              owner: "mona",
              number: 1,
              repo: "mona/kiosk",
              ...wrong,
            })
          ).body,
          "result",
          "isError",
        ),
      ).toBe(true);
  });

  it("open_issue opens an issue into a Project, with its field values, in one call", async () => {
    const w = fakeWorld({
      repo: repoAnswer,
      project: projectAnswer,
      tenant: tenantAnswer,
    });
    const r = await callTool(w, w.accounts.person.token, "open_issue", {
      repo: "mona/kiosk",
      title: "Fence the fuel pumps",
      parent: 4,
      blocked_by: [5],
      project: "mona/1",
      project_values: { Status: "Todo" },
    });
    expect(at(r.body, "result", "isError")).toBeUndefined();
    // Its most calls, each once: no Project read grows with anything.
    // Fewer than its bound by one, as the issue isn't sent again, and by the images it doesn't give.
    expect(w.repoCalls()).toHaveLength(
      (ALL_TOOLS.find((t) => t.name === "open_issue")?.bound ?? 0) -
        1 -
        MAX_IMAGES,
    );
    const posted = w.sent.filter((c) => c.to === "project");
    expect(posted.map((c) => [c.method, c.path])).toEqual([
      ["GET", "/"],
      ["POST", "/items/batch"],
    ]);
    expect(at(posted[1]?.body, "numbers")).toEqual([8]);
    expect(at(posted[1]?.body, "values")).toEqual([]);
    expect(at(posted[1]?.body, "named")).toEqual([
      { field: "Status", value: "Todo" },
    ]);
    expect(at(r.body, "result", "structuredContent", "project_item")).toBe(
      P_ITEM.itemId,
    );
    expect(at(r.body, "result", "content", 0, "text")).toMatch(
      /in the Project mona\/1/,
    );
    // There before it was asked, as its auto-add workflow puts it: said so, and not as unreadable.
    const first = fakeWorld({
      repo: repoAnswer,
      project: (s) => {
        const a = projectAnswer(s);
        return s.path === "/items/batch"
          ? { ...a, body: { ...Object(a.body), added: [] } }
          : a;
      },
      tenant: tenantAnswer,
    });
    const there = await callTool(
      first,
      first.accounts.person.token,
      "open_issue",
      {
        repo: "mona/kiosk",
        title: "Fence the fuel pumps",
        project: "mona/1",
      },
    );
    expect(
      at(there.body, "result", "structuredContent", "project_refused"),
    ).toMatch(/^it was there already/);
    for (const wrong of [
      { project: "mona" },
      { project: "mona/0" },
      { project_values: { Status: "Todo" } },
      { project: "mona/404" },
    ]) {
      const before = w.sent.filter((c) => c.to === "repo").length;
      const refused = await callTool(w, w.accounts.person.token, "open_issue", {
        repo: "mona/kiosk",
        title: "Wrong",
        ...wrong,
      });
      expect(at(refused.body, "result", "isError")).toBe(true);
      expect(w.sent.filter((c) => c.to === "repo").length).toBe(before);
    }
  });

  it("open_issue answers a Project the caller can't open as one that isn't there, and opens nothing", async () => {
    const w = fakeWorld({
      repo: repoAnswer,
      project: () => ({
        status: 404,
        body: { error: { type: "not-found", message: "Not Found" } },
      }),
      tenant: tenantAnswer,
    });
    const said = async (project: string) => {
      const r = await callTool(w, w.accounts.person.token, "open_issue", {
        repo: "mona/kiosk",
        title: "Fence the fuel pumps",
        project,
      });
      return JSON.stringify(at(r.body, "result")).replaceAll(project, "it");
    };
    expect(await said("mona/1")).toBe(await said("mona/404"));
    expect(w.sent.filter((c) => c.to === "repo")).toEqual([]);
  });

  it("project_add_field makes a date field, and a single select only with its options", async () => {
    const w = world();
    const add = (more: object) =>
      callTool(w, w.accounts.person.token, "project_add_field", {
        owner: "mona",
        number: 1,
        ...more,
      });
    const made = await add({ name: "Target date", type: "date" });
    expect(at(made.body, "result", "isError")).toBeUndefined();
    const posted = () =>
      w.sent.filter((c) => c.to === "project" && c.path === "/fields");
    expect(posted()[0]?.body).toEqual({
      name: "Target date",
      dataType: "DATE",
      options: [],
      iteration: null,
    });
    for (const wrong of [
      { name: "Area", type: "single_select" },
      { name: "Due", type: "date", options: ["Soon"] },
      { name: "Sprint", type: "iteration", options: ["One"] },
    ])
      expect(at((await add(wrong)).body, "result", "isError")).toBe(true);
    expect(posted().length).toBe(1);
    await add({ name: "Area", type: "single_select", options: ["Web", "API"] });
    expect(at(posted()[1]?.body, "options")).toEqual([
      { id: null, name: "Web", color: "GRAY", description: "" },
      { id: null, name: "API", color: "GRAY", description: "" },
    ]);
    expect(
      at(
        (await add({ name: "Areas", type: "multi_select" })).body,
        "result",
        "isError",
      ),
    ).toBe(true);
    await add({ name: "Areas", type: "multi_select", options: ["Web"] });
    expect(at(posted()[2]?.body, "dataType")).toBe("MULTI_SELECT");
  });

  it("project_add_field makes an iteration field from its start and length", async () => {
    const w = world();
    const add = (more: object) =>
      callTool(w, w.accounts.person.token, "project_add_field", {
        owner: "mona",
        number: 1,
        name: "Sprint",
        ...more,
      });
    const made = await add({
      type: "iteration",
      start_date: "2027-01-04",
      duration_days: 7,
    });
    expect(at(made.body, "result", "isError")).toBeUndefined();
    const posted = () =>
      w.sent.filter((c) => c.to === "project" && c.path === "/fields");
    expect(at(posted()[0]?.body, "iteration")).toEqual({
      startDate: "2027-01-04",
      duration: 7,
      iterations: [],
    });
    await add({ type: "iteration" });
    expect(at(posted()[1]?.body, "iteration", "duration")).toBe(14);
    for (const wrong of [
      { type: "iteration", start_date: "next week" },
      { type: "iteration", duration_days: 99 },
      { type: "date", start_date: "2027-01-04" },
    ])
      expect(at((await add(wrong)).body, "result", "isError")).toBe(true);
    expect(posted().length).toBe(2);
  });

  it("project_change_field renames, replaces options by name, adds iterations and deletes, in a read and a write", async () => {
    const sprint: Projects.FieldVal = {
      ...P_FIELD(4, "Sprint", "ITERATION"),
      updatedAt: 7,
      iteration: {
        startDay: 1,
        duration: 14,
        iterations: [
          {
            id: "i1",
            title: "Iteration 1",
            startDate: "2027-01-04",
            duration: 14,
          },
          {
            id: "i2",
            title: "Iteration 2",
            startDate: "2027-01-18",
            duration: 14,
          },
        ],
      },
    };
    const fields = [...P_FIELDS, sprint];
    const w = fakeWorld({
      project: (s) => {
        if (s.method === "GET" && s.path === "/fields")
          return { status: 200, body: { project: P_PROJECT, fields } };
        if (s.path === "/fields/deleted")
          return {
            status: 200,
            body: {
              deleted: [
                { fieldId: 9, name: "Points" },
                { fieldId: 8, name: "Points" },
              ],
            },
          };
        const answered = projectAnswer(s);
        if (s.method === "DELETE")
          return {
            status: 200,
            body: {
              ...Object(answered.body),
              restorableUntil: Date.UTC(2027, 2, 23, 12),
            },
          };
        return s.path === "/fields/9/restore"
          ? {
              status: 200,
              body: {
                ...Object(answered.body),
                field: P_FIELD(9, "Points (restored)", "NUMBER"),
                was: "Points",
              },
            }
          : answered;
      },
      tenant: tenantAnswer,
    });
    const change = (more: object) =>
      callTool(w, w.accounts.person.token, "project_change_field", {
        owner: "mona",
        number: 1,
        ...more,
      });
    const writes = () =>
      w.sent.filter((c) => c.to === "project" && c.method !== "GET");

    const options = await change({
      field: "status",
      options: ["Todo", "doing", "DONE"],
    });
    expect(at(options.body, "result", "isError")).toBeUndefined();
    expect(writes()[0]?.path).toBe("/fields/2");
    expect(writes()[0]?.body).toEqual({
      name: null,
      options: [
        { id: "o1", name: "Todo", color: "GRAY", description: "" },
        { id: null, name: "doing", color: "GRAY", description: "" },
        { id: "o2", name: "DONE", color: "GREEN", description: "" },
      ],
      iteration: null,
      expectUpdatedAt: 1,
    });
    // One read of the fields and one write: the bound of 3 with the directory.
    expect(w.sent.filter((c) => c.to === "project").length).toBe(2);

    await change({ field: "Sprint", add_iterations: 2, new_name: "Cycle" });
    expect(writes()[1]?.body).toEqual({
      name: "Cycle",
      options: null,
      iteration: {
        startDate: "2027-01-04",
        duration: 14,
        iterations: [
          {
            id: "i1",
            title: "Iteration 1",
            startDate: "2027-01-04",
            duration: 14,
          },
          {
            id: "i2",
            title: "Iteration 2",
            startDate: "2027-01-18",
            duration: 14,
          },
          {
            id: null,
            title: "Iteration 3",
            startDate: "2027-02-01",
            duration: 14,
          },
          {
            id: null,
            title: "Iteration 4",
            startDate: "2027-02-15",
            duration: 14,
          },
        ],
      },
      expectUpdatedAt: 7,
    });

    const gone = await change({ field: "Points", delete: true });
    expect(at(gone.body, "result", "isError")).toBeUndefined();
    expect(writes()[2]?.method).toBe("DELETE");
    expect(writes()[2]?.path).toBe("/fields/3");
    expect(JSON.stringify(gone.body)).toContain(
      "Until 2027-03-23, project_change_field with restore: true",
    );

    // Of two deleted under one name, the one deleted last; and one that isn't there names those that are.
    const back = await change({ field: "points", restore: true });
    expect(at(back.body, "result", "isError")).toBeUndefined();
    expect([writes()[3]?.method, writes()[3]?.path]).toEqual([
      "POST",
      "/fields/9/restore",
    ]);
    expect(JSON.stringify(back.body)).toContain("as Points (restored)");
    const none = await change({ field: "Effort", restore: true });
    expect(at(none.body, "result", "isError")).toBe(true);
    expect(JSON.stringify(none.body)).toContain("restored: Points, Points");

    for (const wrong of [
      { field: "Points" },
      { field: "Points", delete: true, new_name: "P" },
      { field: "Points", restore: true, delete: true },
      { field: "Points", add_iterations: 1 },
      { field: "Points", options: [] },
      { field: "Effort", new_name: "Size" },
    ])
      expect(at((await change(wrong)).body, "result", "isError")).toBe(true);
    expect(writes().length).toBe(4);
  });

  it("project_save_view saves a view whole by field names, and moves it", async () => {
    const w = world();
    const r = await callTool(
      w,
      w.accounts.person.token,
      "project_save_view",
      VALID_ARGS["project_save_view"] ?? {},
    );
    expect(at(r.body, "result", "isError")).toBeUndefined();
    const patch = w.sent.find(
      (c) => c.to === "project" && c.method === "PATCH",
    );
    expect(patch?.path).toBe("/views/1");
    expect(patch?.body).toEqual({
      layout: "board",
      sortBy: [{ fieldId: 3, direction: "desc" }],
      groupBy: [2],
      fieldSums: { fields: [3], count: true },
      sliceBy: null,
      after: null,
    });
  });

  it("project_view reads a view's items with their values by name", async () => {
    const w = world();
    const r = await callTool(w, w.accounts.person.token, "project_view", {
      owner: "mona",
      number: 1,
    });
    // One Project call: view 0, the first, with its views and fields.
    expect(
      w.sent.filter((c) => c.to === "project").map((c) => c.path.split("?")[0]),
    ).toEqual(["/views/0/items"]);
    expect(at(r.body, "result", "structuredContent", "items")).toEqual([
      { item: 3, type: "draft", title: "Plan", values: { Status: "Done" } },
    ]);
    expect(at(r.body, "result", "structuredContent", "view", "fields")).toEqual(
      ["Title", "Status"],
    );
  });

  it("project_view gives what built-in fields read off an issue or pull request, by their names", async () => {
    const fields = [
      ...P_FIELDS,
      P_FIELD(4, "Reviewers", "REVIEWERS"),
      P_FIELD(5, "Linked pull requests", "LINKED_PULL_REQUESTS"),
      P_FIELD(6, "Milestone", "MILESTONE"),
      P_FIELD(7, "Sub-issues progress", "SUB_ISSUES_PROGRESS"),
    ];
    const facts: Projects.ContentFacts = {
      repoId: 501,
      owner: "mona",
      repo: "kiosk",
      number: 21,
      isPull: true,
      title: "Fix it",
      state: "open",
      stateReason: null,
      merged: false,
      type: null,
      author: null,
      assignees: [],
      labels: [],
      milestone: {
        number: 1,
        title: "v1",
        description: null,
        dueOn: null,
        state: "open",
      },
      parent: null,
      parentTitle: null,
      draft: false,
      linkedPulls: [],
      reviewers: [
        { person: P_PERSON, word: "commented" },
        { person: { ...P_PERSON, login: "ines" }, word: "requested" },
      ],
      subIssues: { total: 0, completed: 0 },
      createdAt: 1,
      updatedAt: 1,
      closedAt: null,
    };
    const issue: Projects.ContentFacts = {
      ...facts,
      number: 20,
      isPull: false,
      milestone: null,
      reviewers: [],
      linkedPulls: [
        {
          number: 21,
          title: "Fix it",
          state: "open",
          merged: false,
          draft: false,
        },
        {
          number: 19,
          title: "Try",
          state: "closed",
          merged: true,
          draft: false,
        },
      ],
      subIssues: { total: 3, completed: 1 },
    };
    const w = fakeWorld({
      tenant: tenantAnswer,
      project: (s) => {
        const a = projectAnswer(s);
        if (!/^\/views\/\d+\/items/.test(s.path)) return a;
        const body = a.body as Projects.FramedViewItems;
        return {
          status: 200,
          body: {
            ...body,
            fields,
            page: {
              rows: [
                {
                  ...P_ITEM,
                  itemId: 5,
                  values: [],
                  content: { type: "PullRequest", facts },
                },
                {
                  ...P_ITEM,
                  itemId: 6,
                  values: [],
                  content: { type: "Issue", facts: issue },
                },
              ],
              total: 2,
              after: null,
            },
          } satisfies Projects.FramedViewItems,
        };
      },
    });
    const r = await callTool(w, w.accounts.person.token, "project_view", {
      owner: "mona",
      number: 1,
    });
    const items = at(r.body, "result", "structuredContent", "items");
    expect(at(items, 0, "values")).toEqual({
      Reviewers: [
        { login: P_PERSON.login, review: "commented" },
        { login: "ines", review: "requested" },
      ],
      Milestone: "v1",
    });
    expect(at(items, 1, "values")).toEqual({
      "Linked pull requests": [
        { number: 21, state: "open" },
        { number: 19, state: "merged" },
      ],
      "Sub-issues progress": { total: 3, completed: 1 },
    });
  });
});

describe("projects: an owner's and a repository's Projects (listedProjects)", () => {
  // mona's in the fake directory: 1 Launch (private), 2 Zebra (closed), 3 Beta, each linked to
  // mona/kiosk; hubot's 1, private.
  const outside = () =>
    fakeWorld({
      project: projectAnswer,
      repo: repoAnswer,
      tenant: (s) =>
        s.path === "/projects/standing"
          ? {
              status: 200,
              body: { standing: "outside", cap: null, repos: [] },
            }
          : tenantAnswer(s),
    });
  const listed = async (
    w: ReturnType<typeof outside>,
    token: string,
    args: Readonly<Record<string, unknown>>,
  ) => {
    const r = await callTool(w, token, "projects", args);
    expect(at(r.body, "result", "isError")).toBeUndefined();
    const got = at(r.body, "result", "structuredContent");
    return {
      numbers: arrayAt(at(got, "projects")).map((p) => at(p, "number")),
      closed: arrayAt(at(got, "projects"))
        .filter((p) => at(p, "closed") === true)
        .map((p) => at(p, "number")),
      open: at(got, "open"),
      closedCount: at(got, "closed"),
      next: at(got, "next"),
    };
  };

  it("lists open and closed together, newest number first, with both counts", async () => {
    const w = outside();
    const got = await listed(w, w.accounts.person.token, { owner: "mona" });
    expect(got).toEqual({
      numbers: [3, 2, 1],
      closed: [2],
      open: 2,
      closedCount: 1,
      next: null,
    });
    // mona's own: no Tenant asked.
    expect(w.sent.filter((s) => s.to === "tenant")).toEqual([]);
  });

  it("hides a private Project from a stranger, and shows it to its owner", async () => {
    const w = outside();
    // mona is a stranger to hubot's Tenant; her agent, to hers here.
    expect(
      (await listed(w, w.accounts.person.token, { owner: "hubot" })).numbers,
    ).toEqual([]);
    expect(
      (await listed(w, w.accounts.agent.token, { owner: "mona" })).numbers,
    ).toEqual([3, 2]);
    expect(
      (await listed(w, w.accounts.person.token, { repo: "mona/kiosk" }))
        .numbers,
    ).toEqual([3, 2, 1]);
  });

  it("pages by before, the next of the page before, with none repeated or lost", async () => {
    const w = outside();
    const token = w.accounts.person.token;
    const one = await listed(w, token, { owner: "mona", limit: 2 });
    expect(one.numbers).toEqual([3, 2]);
    expect(typeof one.next).toBe("string");
    const two = await listed(w, token, {
      owner: "mona",
      limit: 2,
      before: one.next,
    });
    expect(two.numbers).toEqual([1]);
    expect(two.next).toBeNull();
  });

  it("refuses a Project's number as `before`, rather than answer another page", async () => {
    const w = outside();
    for (const before of [2, "2"]) {
      const r = await callTool(w, w.accounts.person.token, "projects", {
        owner: "mona",
        before,
      });
      expect(at(r.body, "result", "isError")).toBe(true);
      expect(String(at(r.body, "result", "content", 0, "text"))).toContain(
        "before must be the `next` of the page before",
      );
    }
  });
});

describe("suspending an agent with everyone below it", () => {
  const tools = ["suspend_agent", "unsuspend_agent", "agent"] as const;
  const methods = {
    suspend_agent: "PUT",
    unsuspend_agent: "DELETE",
    agent: "GET",
  };

  it("asks the agent named, or a person's own account for all of theirs, within each tool's bound, on a claim auth takes", async () => {
    for (const name of tools)
      for (const [agent, to] of [
        ["scout", SCOUT],
        ["mona", PERSON.id],
      ] as const) {
        const w = fakeWorld({ account: accountAnswer });
        const r = await callTool(w, w.accounts.person.token, name, {
          agent,
          everyone_below: true,
        });
        expect(at(r.body, "result", "isError"), name).toBeUndefined();
        expect(at(r.body, "result", "structuredContent"), name).toMatchObject({
          done: false,
          counts: { agents: 2, waiting: 1, suspending: 1 },
          agents: [{ login: "mona/scout" }, { state: "waiting" }],
        });
        const calls = w.repoCalls();
        const bound = ALL_TOOLS.find((t) => t.name === name)?.bound ?? 0;
        expect(calls.length, name).toBeLessThanOrEqual(bound);
        expect((await refusedOf(name, calls)).refused).toEqual([]);
        const asked = calls.filter((c) => c.to === "account");
        expect(asked.map((c) => c.method)).toEqual([methods[name]]);
        expect(asked[0]?.path).toMatch(/^\/stop\/tree/);
        expect(asked[0]?.name).toBe(`a${String(to)}`);
      }
  });

  it("refuses an everyone_below that isn't true or false before asking auth", async () => {
    for (const name of tools) {
      const w = fakeWorld({ account: accountAnswer });
      const r = await callTool(w, w.accounts.person.token, name, {
        agent: "scout",
        everyone_below: "yes",
      });
      expect(at(r.body, "result", "isError"), name).toBe(true);
      expect(w.repoCalls()).toEqual([]);
    }
  });
});

describe("ask_for_key", () => {
  const args = {
    repo: "mona/kiosk",
    name: "NPM_TOKEN",
    why: "Publishes the kiosk's package",
    hosts: ["registry.npmjs.org"],
    calls: [{ name: "publish", method: "PUT", path: "/kiosk" }],
  };

  it("asks the repository, as a bearer unless it says otherwise, and says who was told and where it's answered", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const r = await callTool(w, w.accounts.agent.token, "ask_for_key", args);
    expect(repoWork(w).map((s) => [s.method, s.path, s.body])).toEqual([
      [
        "POST",
        "/keys/asks",
        {
          name: args.name,
          why: args.why,
          where: {
            hosts: args.hosts,
            headers: [{ header: "authorization", how: "bearer" }],
            calls: args.calls,
          },
        },
      ],
    ]);
    const out = at(r.body, "result", "structuredContent");
    expect(at(out, "reached")).toEqual(["mona"]);
    expect(at(out, "page")).toContain("/mona/kiosk/settings/keys/asks/4");
  });

  it("says to ask in words when nobody it answers to may give one", async () => {
    const w = fakeWorld({
      repo: (s) =>
        s.path === "/keys/asks"
          ? { status: 201, body: askedKey([]) }
          : repoAnswer(s),
    });
    const r = await callTool(w, w.accounts.agent.token, "ask_for_key", args);
    expect(at(r.body, "result", "isError")).toBeUndefined();
    expect(JSON.stringify(at(r.body, "result", "content"))).toContain(
      "in words",
    );
  });

  it("asks whoever it belongs to, for a key to have wherever it works, saying where that is now", async () => {
    const w = fakeWorld({
      repo: repoAnswer,
      reads: (s) => ({
        status: 200,
        body: {
          ...ALL_READ,
          found: JSON.stringify(s.body).includes('"owner":"mona"')
            ? [{ asked: "mona/kiosk", repo: KIOSK }]
            : [],
        },
      }),
      tenant: (s) =>
        s.path === "/account-keys/asks"
          ? { status: 201, body: askedKey(["mona"]) }
          : { status: 404, body: {} },
    });
    const { repo: _where, ...nowhere } = args;
    // hubot/kiosk is there and not this agent's to read: the same answer as for one there isn't, and kept as none.
    const answers = [];
    for (const sent of [
      args,
      nowhere,
      { ...args, repo: "hubot/kiosk" },
      { ...args, repo: "hubot/nothing" },
    ]) {
      const r = await callTool(w, w.accounts.agent.token, "ask_for_key", {
        ...sent,
        whose: "owner",
      });
      expect(at(r.body, "result", "isError")).toBeUndefined();
      answers.push(at(r.body, "result"));
    }
    expect(answers[2]).toEqual(answers[3]);
    expect(w.sent.filter((s) => s.path === "/keys/asks")).toEqual([]);
    expect(
      w.sent
        .filter((s) => s.to === "tenant")
        .map((s) => [s.path, at(s.body, "name"), at(s.body, "repoId")]),
    ).toEqual([
      ["/account-keys/asks", "NPM_TOKEN", expect.any(Number)],
      ["/account-keys/asks", "NPM_TOKEN", null],
      ["/account-keys/asks", "NPM_TOKEN", null],
      ["/account-keys/asks", "NPM_TOKEN", null],
    ]);
    // A repository's still needs one.
    const r = await callTool(w, w.accounts.agent.token, "ask_for_key", nowhere);
    expect(at(r.body, "result", "isError")).toBe(true);
  });

  it("asks nothing until it says which requests, since any is the widest", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const { calls: _any, ...rest } = args;
    const r = await callTool(w, w.accounts.agent.token, "ask_for_key", rest);
    expect(at(r.body, "result", "isError")).toBe(true);
    expect(repoWork(w)).toEqual([]);
  });
});

describe("whether a text ends in a question", () => {
  it.each([
    ["Feet or meters?", true],
    [
      "The table is ready.\n\n@mona, **may I delete the old charts?** They're two years old.",
      true,
    ],
    ["Should it read `tides.csv`?", true],
    ["Is it [this one](https://harbor.example/a?b=1)?", true],
    ["Feet or meters?\n\nI'm going on with meters.", false],
    ["> Feet or meters?\n\nMeters.", false],
    ["Meters.\n\n> Feet or meters?", false],
    ["See https://harbor.example/tides?", false],
    ["Run this:\n\n```sh\ncurl 'x?'\nwhat now?\n```", false],
    ["Done.", false],
    ["", false],
  ])("%j: %s", (text, asks) => {
    expect(endsAsking(text)).toBe(asks);
  });
});
