// Each route's subrequest bound (routes.ts): its worst case, driven through the service against the
// fakes, makes no more calls than the table says (resources.ts declares the table's most).
import { issueId } from "@githost/github-shapes/ids";
import { REQUEST_RETRIES } from "@githost/directory/read";
import { beforeEach, describe, expect, it } from "vitest";
import { agentAccount, messageInbox } from "./agent-fakes.ts";
import * as Orgs from "@githost/rest/orgs";
import * as CodespacesRest from "@githost/rest/codespaces";
import * as OwnCodespacesRest from "@githost/rest/own-codespaces";
import * as TunnelsRest from "@githost/rest/tunnels";
import * as Archived from "@githost/rest/archived";
import * as Actions from "@githost/rest/actions";
import * as Ci from "@githost/rest/ci";
import * as Activity from "@githost/rest/activity";
import * as Events from "@githost/rest/events";
import * as Commits from "@githost/rest/commits";
import * as Collaborators from "@githost/rest/collaborators";
import * as Forks from "@githost/rest/forks";
import * as Invitations from "@githost/rest/invitations";
import * as Issues from "@githost/rest/issues";
import * as Branches from "@githost/rest/branches";
import * as Protection from "@githost/rest/protection";
import * as Webhooks from "@githost/rest/webhooks";
import * as Pulls from "@githost/rest/pulls";
import * as Reviews from "@githost/rest/reviews";
import * as ReleaseNotes from "@githost/rest/release-notes";
import * as Releases from "@githost/rest/releases";
import * as Deployments from "@githost/rest/deployments";
import * as CommitsRest from "@githost/rest/commits";
import * as Code from "@githost/rest/code";
import * as Contents from "@githost/rest/contents";
import * as ProvenanceRest from "@githost/rest/provenance";
import * as PushHooksRest from "@githost/rest/pushhooks";
import * as Repos from "@githost/rest/repos";
import * as Search from "@githost/rest/search";
import * as Users from "@githost/rest/users";
import * as Overlaps from "@githost/rest/overlaps";
import * as SecretScanning from "@githost/rest/secret-scanning";
import * as Watches from "@githost/rest/watches";
import * as NotificationsRest from "@githost/rest/notifications";
import * as ReadyRest from "@githost/rest/ready";
import * as Push from "@githost/rest/push";
import * as Me from "@githost/rest/me";
import * as Plans from "@githost/rest/plans";
import * as AgentsRest from "@githost/rest/agents";
import * as HomeRest from "@githost/rest/home";
import * as IssueSpendRest from "@githost/rest/issue-spend";
import * as SpentRest from "@githost/rest/spent";
import * as DeletedProjects from "../src/rest/deleted-projects-ops.ts";
import * as DeletedRest from "@githost/rest/deleted";
import * as Tags from "@githost/rest/tags";
import * as GitObjects from "@githost/rest/git-objects";
import * as Collaborator from "../src/rest/collaborator-ops.ts";
import * as Reach from "../src/rest/reach-ops.ts";
import * as OrgPeople from "../src/rest/org-people-ops.ts";
import * as AdminOwners from "../src/admin/admin-owners.ts";
import * as OrgCodespacesList from "../src/rest/org-codespaces-list-ops.ts";
import * as OrgCodespaces from "../src/rest/org-codespaces-ops.ts";
import * as BlocksOps from "../src/rest/blocks-ops.ts";
import * as OrgV3 from "../src/rest/org-v3-ops.ts";
import * as MachineTimeOps from "../src/rest/machine-time-ops.ts";
import * as ProjectsOps from "../src/rest/projects-ops.ts";
import * as AdminOrgs from "../src/admin/admin-orgs.ts";
import * as Credential from "@githost/auth/credential";
import { nodeId } from "@githost/github-shapes/ids";
import {
  API_ROUTES,
  CALLER_CALLS,
  GRAPHQL_SUBREQUESTS,
  REST_ROUTES,
  BESIDE_CALLS,
  REFUSAL_CALLS,
  apiMaxSubrequests,
} from "../src/routes.ts";
import {
  JOIN_CODE,
  JOIN_ID,
  SCOUT_ID,
  reportSeal,
  fakeWorld,
  githubFetchSeal,
  keyUseSeal,
  update,
  carriedClaim,
  engineClaim,
  runnerSeal,
  type Answer,
  type FakeWorld,
  type Sent,
} from "./fakes.ts";
import { ADMIN_AUTH, ORIGIN, call, lastStatus, stated } from "./http.ts";
import { SESSION, sessionAccount } from "./session-fakes.ts";
import { TOKEN_ID, tokenAccount } from "./token-fakes.ts";

/** An authenticated caller's fixed calls (routes.ts CALLER_CALLS): a limiter or auth's charge, and auth's verify (2), and what its Reads may add (REQUEST_RETRIES). */
const CALLER = 2 + REQUEST_RETRIES;

function boundOf(method: string, path: string): number {
  const route = API_ROUTES.find((r) => r.method === method && r.path === path);
  if (route === undefined) throw new Error("no route " + method + " " + path);
  return route.subrequests;
}

/** A status as REST answers it (fakes.ts's Tenant keeps it). */
const SAID = {
  id: 4,
  at: "2026-12-03T00:00:00.000Z",
  agent: "mona/scout",
  session: null,
  text: "Moving the carriers",
  issue: { repository_id: 501, repo: "acceptance/pin", number: 7 },
  // Its session sleeps on a usage limit.
  session_now: {
    state: "asleep",
    cause: "limit",
    at: "2026-12-03T00:00:00.000Z",
  },
  agent_now: null,
};

/** A runner's credential, which runnerWorld's Account verifies as runner rn-1 of account 9. */
const RUNNER_CREDENTIAL = Credential.mint("n", 9);

/** The seals auth answers a runner's calls with: made for each test, as one lasts a minute. */
const runnerSeals = { computer: "", codespace: "" };
beforeEach(async () => {
  runnerSeals.computer = await runnerSeal("rn-1", 9);
  runnerSeals.codespace = await runnerSeal("runner-c", 101);
});

/** A world whose Account verifies RUNNER_CREDENTIAL and whose RunnerQueue answers each call. */
function runnerWorld(): FakeWorld {
  return fakeWorld({
    account: (s) =>
      s.path === "/runner/verify"
        ? {
            status: 200,
            body: { seal: runnerSeals.computer, runner: "rn-1", ownerId: 9 },
          }
        : s.path.startsWith("/session/token")
          ? { status: 200, body: { token: "t", expiresAt: 1000 } }
          : /^\/transcripts\/s-1\/(?:pictures|subagents)\//.test(s.path)
            ? { status: 200, body: { kept: true } }
            : s.path === "/transcripts/s-1/changes" ||
                s.path === "/session/s-1/apps"
              ? { status: 200, body: { at: 1 } }
              : s.path.startsWith("/transcripts/")
                ? { status: 200, body: { bytes: 1, final: false } }
                : s.path === "/session/ends"
                  ? { status: 200, body: {} }
                  : s.path === "/codespaces/credential"
                    ? // Its worst: refused, with who decided named (the directory, 1).
                      {
                        status: 200,
                        body: { token: null, why: "not-allowed", by: 9 },
                      }
                    : s.path.startsWith("/codespaces/keep/k-") ||
                        s.path === "/runner/next-version"
                      ? { status: 204, body: null }
                      : undefined,
    runnerQueue: (s) =>
      s.path === "/"
        ? {
            status: 200,
            body: {
              runner: {
                runnerId: "rn-1",
                ownerId: 9,
                ownerType: "User",
                name: "box",
                kind: "container",
                agentId: 7,
                capacity: 1,
              },
              sessions: [],
              folders: [],
              jobs: [],
              openJobs: 0,
              limitedAt: null,
              jobsPrunedBefore: null,
              workflowRepos: [],
            },
          }
        : s.path === "/jobs/take"
          ? { status: 200, body: { job: null } }
          : s.path.endsWith("/ack")
            ? {
                status: 200,
                body: {
                  job: { id: "0123456789abcdef", kind: "start", state: "done" },
                },
              }
            : s.path === "/report"
              ? { status: 200, body: { stop: [], unknown: [] } }
              : s.path === "/socket"
                ? {
                    status: 409,
                    body: { message: "a container takes over HTTP" },
                  }
                : s.path.endsWith("/state")
                  ? { status: 204, body: null }
                  : s.path.endsWith("/agent")
                    ? { status: 200, body: { agentId: 2 ** 40 + 5 } }
                    : undefined,
  });
}

/** A container start's login calls, with stand-ins: a box that is no seal. */
const LOGIN_BOOT = "11111111-1111-4111-8111-111111111111";
const LOGIN_ASK = { boot: LOGIN_BOOT };
const LOGIN_RENEW = { boot: LOGIN_BOOT, generation: 1 };
const LOGIN_PUT = { ...LOGIN_RENEW, box: "stand-in-box-2", expiresAt: 2 };

/** Each runner protocol route, a path that reaches it, its body, and whether the case is its worst. */
const RUNNER_CALLS: readonly (readonly [
  string,
  string,
  string,
  unknown,
  boolean,
])[] = [
  ["GET", "/api/runner", "/api/runner", undefined, true],
  // Its worst waits on a channel the fakes don't answer: the bound counts its retries.
  [
    "POST",
    "/api/runner/jobs/take",
    "/api/runner/jobs/take",
    { wait: 1 },
    false,
  ],
  [
    "POST",
    "/api/runner/jobs/:id/ack",
    "/api/runner/jobs/0123456789abcdef/ack",
    { ok: true },
    true,
  ],
  [
    "POST",
    "/api/runner/sessions/:id/state",
    "/api/runner/sessions/s-1/state",
    { state: "asleep" },
    true,
  ],
  // Its worst is a credential that ends between its two calls: 1 more, the limiter's (runner.test.ts).
  [
    "POST",
    "/api/runner/next-version",
    "/api/runner/next-version",
    { version: "0.9.13", target: "aarch64-apple-darwin.tar.gz" },
    false,
  ],
  ["POST", "/api/runner/report", "/api/runner/report", {}, true],
  ["POST", "/api/runner/credential", "/api/runner/credential", undefined, true],
  [
    "POST",
    "/api/runner/keep/:id",
    "/api/runner/keep/k-1",
    { clones: [{ path: "/workspaces/harbor", nothing: true }] },
    true,
  ],
  [
    "POST",
    "/api/runner/keep/:id",
    "/api/runner/keep/k-2",
    { downloads: [] },
    true,
  ],
  [
    "POST",
    "/api/runner/sessions/:id/token",
    "/api/runner/sessions/s-1/token",
    undefined,
    true,
  ],
  [
    "PUT",
    "/api/runner/sessions/:id/transcript",
    "/api/runner/sessions/s-1/transcript?offset=0",
    "x",
    true,
  ],
  [
    "PUT",
    "/api/runner/sessions/:id/transcript/pictures/:sha256",
    "/api/runner/sessions/s-1/transcript/pictures/" + "a".repeat(64),
    "x",
    true,
  ],
  [
    "PUT",
    "/api/runner/sessions/:id/transcript/subagents/:call",
    "/api/runner/sessions/s-1/transcript/subagents/toolu_1?state=finished",
    "x",
    true,
  ],
  [
    "PUT",
    "/api/runner/sessions/:id/changes",
    "/api/runner/sessions/s-1/changes",
    '{"clones":[]}',
    true,
  ],
  [
    "PUT",
    "/api/runner/sessions/:id/apps",
    "/api/runner/sessions/s-1/apps",
    '{"apps":[]}',
    true,
  ],
];

interface Case {
  readonly method: string;
  readonly route: string;
  readonly name: string;
  /** Exactly the bound: the worst case reaches it. */
  readonly exact: boolean;
  /** Of an exact one's bound, what's kept for its Reads' retries, which a directory that answers in time never needs. */
  readonly spare?: number | undefined;
  run(): Promise<FakeWorld>;
}

/** Each principal route, a path that reaches it, and its body: each reaches its bound. */
/** A route of the issues area: issues, their comments and reactions, labels, milestones. */
const issuesRoute = (path: string): boolean =>
  /\/repos\/:owner\/:repo\/(issues|labels|milestones|assignees)/.test(path);

const PIN_ = "/api/v3/repos/acceptance/pin";
const R_ = "/api/v3/repos/:owner/:repo";

/** A route of the pulls area: pull requests, their reviews and comments, the merge queue. */
const pullsRoute = (path: string): boolean =>
  /\/repos\/:owner\/:repo\/(pulls|merge-queue|commits\/:commit_sha\/pulls)/.test(
    path,
  );

/** A write of the accounts and repositories area: its key is `METHOD path`. */
const accountRoute = (key: string): boolean =>
  /^(POST \/api\/v3\/(user|orgs\/:org)\/repos|(PATCH|DELETE) \/api\/v3\/repos\/:owner\/:repo|PATCH \/api\/v3\/user|\w+ \/api\/v3\/users\/:username\/site_admin|GET \/api\/v3\/users\/:username\/(received_events|events(\/public)?)|(PUT|DELETE) \/api\/v3\/repos\/:owner\/:repo\/collaborators\/:username|GET \/api\/v3\/repos\/:owner\/:repo\/collaborators|\w+ \/api\/v3\/user\/repository_invitations(\/:invitation_id)?|GET \/api\/v3\/repos\/:owner\/:repo\/(activity|events)|\w+ \/api\/v3\/repos\/:owner\/:repo\/(forks|merge-upstream|transfer)|\w+ \/api\/v3\/repos\/:owner\/:repo\/archived-refs(\/(restore|removed|removals|removals\/:id|removals\/:id\/confirm))?|DELETE \/api\/v3\/repos\/:owner\/:repo\/lfs\/files\/:oid|DELETE \/api\/v3\/repos\/:owner\/:repo\/git\/refs\/\*ref|POST \/api\/v3\/repos\/:owner\/:repo\/provenance\/sessions|GET \/api\/v3\/repos\/:owner\/:repo\/push-hooks|GET \/api\/v3\/repos\/:owner\/:repo\/(commits|provenance)\/:ref|POST \/api\/v3\/repos\/:owner\/:repo\/files|GET \/api\/v3\/repos\/:owner\/:repo\/(commits|compare\/\*basehead|blame\/\*path|tarball\/\*ref|zipball\/\*ref|contents\/\*path|readme|readme\/\*dir|git\/trees\/:sha|git\/blobs\/:sha|tags|git\/refs|git\/(refs|matching-refs|ref)\/\*ref|git\/(tags|commits)\/:sha)|POST \/api\/v3\/repos\/:owner\/:repo\/git\/\w+|PATCH \/api\/v3\/repos\/:owner\/:repo\/git\/refs\/\*ref|(PUT|DELETE) \/api\/v3\/repos\/:owner\/:repo\/contents\/\*path)$/.test(
    key,
  );

/** A route of the CI and protection area. */
const ciRoute = (path: string): boolean =>
  /\/repos\/:owner\/:repo\/(check-runs|check-suites|statuses|branches|actions|rules|rulesets|commits\/:ref\/(check-runs|check-suites|check-annotations|status|statuses|rollup))/.test(
    path,
  );

/** An import's route (src/rest/imports-ops.ts), in either name form. */
const importsRoute = (path: string): boolean => /\/imports(\/|$)/.test(path);
/** An export's route (src/rest/export-ops.ts). */
const exportRoute = (path: string): boolean =>
  /\/(export|restore)(\/|$)/.test(path);
const EXPORT_ID = "00000000-0000-4000-8000-000000000002";
const IMPORT_ID = "00000000-0000-4000-8000-000000000001";

/** A route of the releases area: releases and their assets. */
const releasesRoute = (path: string): boolean =>
  /\/repos\/:owner\/:repo\/releases/.test(path);

const SHA_ = "e".repeat(40);

/** A route of the deployments area: deployments, their statuses and environments. */
const deploymentsRoute = (path: string): boolean =>
  /\/(repos\/:owner\/:repo|repositories\/:id)\/(deployments|environments)/.test(
    path,
  );

/** A route of the webhooks area. */
const hooksRoute = (path: string): boolean =>
  /\/(repos\/:owner\/:repo|orgs\/:org)\/hooks/.test(path);

/** Webhooks and their deliveries, each called by a person. */
/**
 * An agent that may not write in its goal's repository, and may in thirteen others: five its home names, and eight its
 * person chose a secret for (githost#755).
 */
const SEVERAL = {
  repos: [701, 702, 703, 704, 705].map((id) => ({
    id,
    owner_id: 1,
    name: "r" + String(id),
  })),
  repo: (s: Sent): Answer | undefined =>
    s.path === "/codespaces/may-write"
      ? {
          status: 200,
          body: { may: !s.name.endsWith("501"), private: false },
        }
      : undefined,
  tenant: (s: Sent): Answer | undefined =>
    s.path.startsWith("/views/writes")
      ? {
          status: 200,
          body: {
            among: [801, 802, 803, 804, 805, 806, 807, 808],
            first: [701, 702, 703, 704, 705],
            several: true,
          },
        }
      : undefined,
  /** Its home, which also says it was given keys in more places than a start asks. */
  home: (s: Sent): Answer | undefined =>
    s.path.startsWith("/reach/agent-keys/")
      ? {
          status: 200,
          body: {
            repoIds: Array.from({ length: 20 }, (_, i) => 600 + i),
            more: true,
            accountIds: Array.from({ length: 20 }, (_, i) => 200 + i),
            below: false,
          },
        }
      : SEVERAL.tenant(s),
  /** One key in each place, so whose each is has to be read. Each last said a nearer replaced it, so accounts are told. */
  held: (s: Sent): Answer | undefined =>
    s.path.startsWith("/held")
      ? {
          status: 200,
          body: {
            keys: [
              {
                key: s.name + ".1",
                name: "K_" + s.name.toUpperCase(),
                shape: { prefix: "", length: 40, alphabet: "base62" },
                hosts: ["api.example.com"],
                nearer: "r1.1",
              },
            ],
            more: false,
            left: [],
          },
        }
      : undefined,
  chosen: (s: Sent): Answer | undefined =>
    s.path === "/codespaces/chosen"
      ? {
          status: 200,
          body: {
            secrets: [
              {
                name: "MINE",
                byName: true,
                repoIds: [801, 802, 803, 804, 805, 806, 807, 808],
                more: false,
              },
            ],
          },
        }
      : undefined,
};

const HOOK_CALLS: readonly (readonly [string, string, string, unknown])[] = [
  ["GET", R_ + "/hooks", PIN_ + "/hooks", undefined],
  [
    "POST",
    R_ + "/hooks",
    PIN_ + "/hooks",
    { config: { url: "https://hooks.example.com/", secret: "s" } },
  ],
  ["GET", R_ + "/hooks/:hook_id", PIN_ + "/hooks/1", undefined],
  ["PATCH", R_ + "/hooks/:hook_id", PIN_ + "/hooks/1", { active: false }],
  ["DELETE", R_ + "/hooks/:hook_id", PIN_ + "/hooks/1", undefined],
  [
    "DELETE",
    "/api/v3/admin/users/:username",
    "/api/v3/admin/users/mona",
    undefined,
  ],
  [
    "DELETE",
    "/api/v3/admin/users/:username/authorizations",
    "/api/v3/admin/users/mona/authorizations",
    undefined,
  ],
  ["GET", R_ + "/hooks/:hook_id/config", PIN_ + "/hooks/1/config", undefined],
  [
    "PATCH",
    R_ + "/hooks/:hook_id/config",
    PIN_ + "/hooks/1/config",
    { content_type: "json" },
  ],
  ["POST", R_ + "/hooks/:hook_id/pings", PIN_ + "/hooks/1/pings", undefined],
  [
    "GET",
    R_ + "/hooks/:hook_id/deliveries",
    PIN_ + "/hooks/1/deliveries?per_page=10",
    undefined,
  ],
  [
    "GET",
    R_ + "/hooks/:hook_id/deliveries/:delivery_id",
    PIN_ + "/hooks/1/deliveries/1",
    undefined,
  ],
  [
    "POST",
    R_ + "/hooks/:hook_id/deliveries/:delivery_id/attempts",
    PIN_ + "/hooks/1/deliveries/1/attempts",
    undefined,
  ],
];

/** An organization's webhooks: the same calls, on the organization. */
const ORG_HOOK_CALLS = HOOK_CALLS.filter(([, route]) => hooksRoute(route)).map(
  ([method, route, path, body]) =>
    [
      method,
      route.replace(R_, "/api/v3/orgs/:org"),
      path.replace(PIN_, "/api/v3/orgs/acceptance"),
      body,
    ] as const,
);

/** The caller's own Inbox (user-inbox-ops.ts): push devices, mutes, watches, read markers. */
const USER_INBOX_CALLS: readonly (readonly [
  string,
  string,
  string,
  unknown,
])[] = [
  ["GET", "/api/v3/user/push", "/api/v3/user/push", undefined],
  ["GET", "/api/v3/user/push/devices", "/api/v3/user/push/devices", undefined],
  [
    "POST",
    "/api/v3/user/push/devices",
    "/api/v3/user/push/devices",
    { subscription: {}, name: "phone" },
  ],
  [
    "PATCH",
    "/api/v3/user/push/devices/:id",
    "/api/v3/user/push/devices/d1",
    { name: "phone" },
  ],
  [
    "DELETE",
    "/api/v3/user/push/devices/:id",
    "/api/v3/user/push/devices/d1",
    undefined,
  ],
  [
    "POST",
    "/api/v3/user/push/devices/:id/test",
    "/api/v3/user/push/devices/d1/test",
    undefined,
  ],
  ["GET", "/api/v3/user/mutes", "/api/v3/user/mutes", undefined],
  [
    "DELETE",
    "/api/v3/user/mutes",
    "/api/v3/user/mutes?kind=repo&target=501",
    undefined,
  ],
  ["GET", "/api/v3/user/watches", "/api/v3/user/watches", undefined],
  [
    "GET",
    "/api/v3/user/subscriptions",
    "/api/v3/user/subscriptions",
    undefined,
  ],
  [
    "PUT",
    "/api/v3/user/marks/*thing",
    "/api/v3/user/marks/record:501/roadmap",
    { at: 1 },
  ],
];

/** GitHub's codespaces over agents' machines (codespaces-ops.ts). */
const CODESPACES_CALLS: readonly (readonly [
  string,
  string,
  string,
  unknown,
])[] = [
  ["GET", "/api/v3/user/codespaces", "/api/v3/user/codespaces", undefined],
  [
    "GET",
    "/api/v3/repos/:owner/:repo/codespaces",
    "/api/v3/repos/mona/pin/codespaces",
    undefined,
  ],
  [
    "GET",
    "/api/v3/repos/:owner/:repo/codespaces/machines",
    "/api/v3/repos/mona/pin/codespaces/machines",
    undefined,
  ],
  [
    "GET",
    "/api/v3/repos/:owner/:repo/codespaces/devcontainers",
    "/api/v3/repos/mona/pin/codespaces/devcontainers",
    undefined,
  ],
  [
    "GET",
    "/api/v3/repositories/:id/codespaces/machines",
    "/api/v3/repositories/501/codespaces/machines",
    undefined,
  ],
  [
    "GET",
    "/api/v3/repositories/:id/codespaces/devcontainers",
    "/api/v3/repositories/501/codespaces/devcontainers",
    undefined,
  ],
  [
    "GET",
    "/api/v3/user/codespaces/:codespace_name",
    "/api/v3/user/codespaces/mona-scout-1",
    undefined,
  ],
  [
    "POST",
    "/api/v3/user/codespaces/:codespace_name/start",
    "/api/v3/user/codespaces/mona-scout-1/start",
    undefined,
  ],
  [
    "POST",
    "/api/v3/user/codespaces",
    "/api/v3/user/codespaces",
    { repository_id: 501 },
  ],
  [
    "POST",
    "/api/v3/repos/:owner/:repo/codespaces",
    "/api/v3/repos/acceptance/pin/codespaces",
    {},
  ],
  [
    "DELETE",
    "/api/v3/user/codespaces/:codespace_name",
    "/api/v3/user/codespaces/harbor-abcdefgh23456789",
    undefined,
  ],
  [
    "PATCH",
    "/api/v3/user/codespaces/:codespace_name",
    "/api/v3/user/codespaces/harbor-abcdefgh23456789",
    { display_name: "harbor", machine: "standard-2" },
  ],
  [
    "POST",
    "/api/v3/user/codespaces/:codespace_name/stop",
    "/api/v3/user/codespaces/mona-scout-1/stop",
    undefined,
  ],
  [
    "GET",
    "/api/v3/user/codespaces/:codespace_name/machines",
    "/api/v3/user/codespaces/mona-scout-1/machines",
    undefined,
  ],
];

/** A codespaces route (codespaces-ops.ts). */
const codespacesRoute = (path: string): boolean =>
  path.startsWith("/api/v3/user/codespaces") ||
  path.startsWith("/api/v3/repositories/:id/codespaces") ||
  path.startsWith("/api/v3/repos/:owner/:repo/codespaces");

/** The caller's own agents (user-agents-ops.ts). */
const USER_AGENTS_CALLS: readonly (readonly [
  string,
  string,
  string,
  unknown,
])[] = [
  ["GET", "/api/v3/user/agents", "/api/v3/user/agents", undefined],
  ["GET", "/api/v3/user/home/stops", "/api/v3/user/home/stops", undefined],
  ["GET", "/api/v3/user/home/needs", "/api/v3/user/home/needs", undefined],
  ["GET", "/api/v3/user/home/spend", "/api/v3/user/home/spend", undefined],
  ["GET", "/api/v3/user/spend", "/api/v3/user/spend", undefined],
  [
    "GET",
    "/api/v3/user/home/statuses",
    "/api/v3/user/home/statuses",
    undefined,
  ],
  [
    "DELETE",
    "/api/v3/user/agents/:login",
    "/api/v3/user/agents/scout",
    undefined,
  ],
  [
    "PATCH",
    "/api/v3/user/agents/:login",
    "/api/v3/user/agents/scout",
    { rate_limit: { core: 100 } },
  ],
  [
    "POST",
    "/api/v3/user/agents/:login/restore",
    "/api/v3/user/agents/scout/restore",
    undefined,
  ],
];

/** Deleted repositories and Projects (deleted-repos-ops.ts, deleted-projects-ops.ts). */
const DELETED_CALLS: typeof USER_AGENTS_CALLS = [
  [
    "GET",
    "/api/v3/user/deleted-repos",
    "/api/v3/user/deleted-repos",
    undefined,
  ],
  [
    "GET",
    "/api/v3/orgs/:org/deleted-repos",
    "/api/v3/orgs/acceptance/deleted-repos",
    undefined,
  ],
  [
    "POST",
    "/api/v3/deleted-repos/:id/restore",
    "/api/v3/deleted-repos/7/restore",
    undefined,
  ],
  ["DELETE", "/api/v3/deleted-repos/:id", "/api/v3/deleted-repos/7", undefined],
  ["POST", R_ + "/restore", PIN_ + "/restore", undefined],
  [
    "GET",
    "/api/v3/user/deleted-projects",
    "/api/v3/user/deleted-projects",
    undefined,
  ],
  [
    "GET",
    "/api/v3/orgs/:org/deleted-projects",
    "/api/v3/orgs/acceptance/deleted-projects",
    undefined,
  ],
  [
    "POST",
    "/api/v3/deleted-projects/:id/restore",
    "/api/v3/deleted-projects/7/restore",
    undefined,
  ],
  [
    "DELETE",
    "/api/v3/deleted-projects/:id",
    "/api/v3/deleted-projects/7",
    undefined,
  ],
];

const deletedRoute = (path: string): boolean =>
  /deleted-(repos|projects)/.test(path) || path === R_ + "/restore";

/** A route of the caller's own agents, but creating one (principals-ops.ts). */
const userAgentsRoute = (key: string): boolean =>
  /^(GET \/api\/v3\/user\/(agents|spend|home\/(stops|needs|spend|statuses))|(DELETE|PATCH) \/api\/v3\/user\/agents\/:login|POST \/api\/v3\/user\/agents\/:login\/restore)$/.test(
    key,
  );

/** A route of the caller's own Inbox. */
const userInboxRoute = (path: string): boolean =>
  /^\/api\/v3\/user\/(push|mutes|watches|subscriptions|marks)(\/|$)/.test(path);

/** Repository writes, the caller's profile, site administrators and collaborators. */
const ACCOUNT_CALLS: readonly (readonly [string, string, string, unknown])[] = [
  ["POST", "/api/v3/user/repos", "/api/v3/user/repos", { name: "field-guide" }],
  [
    "POST",
    "/api/v3/orgs/:org/repos",
    "/api/v3/orgs/acceptance/repos",
    { name: "field-guide" },
  ],
  ["PATCH", "/api/v3/user", "/api/v3/user", { name: "Mona" }],
  [
    "PUT",
    "/api/v3/users/:username/site_admin",
    "/api/v3/users/mona/site_admin",
    undefined,
  ],
  [
    "DELETE",
    "/api/v3/users/:username/site_admin",
    "/api/v3/users/mona/site_admin",
    undefined,
  ],
  [
    "PUT",
    R_ + "/collaborators/:username",
    PIN_ + "/collaborators/mona",
    { permission: "pull" },
  ],
  [
    "DELETE",
    R_ + "/collaborators/:username",
    PIN_ + "/collaborators/mona",
    undefined,
  ],
  ["GET", R_ + "/collaborators", PIN_ + "/collaborators", undefined],
  ["PATCH", R_, PIN_, { description: "Pins." }],
  ["GET", R_ + "/topics", PIN_ + "/topics", undefined],
  ["PUT", R_ + "/topics", PIN_ + "/topics", { names: ["pins"] }],
  ["DELETE", R_, PIN_, undefined],
  ["GET", R_ + "/activity", PIN_ + "/activity?direction=asc", undefined],
  ["GET", R_ + "/events", PIN_ + "/events?per_page=10", undefined],
  ["POST", R_ + "/forks", PIN_ + "/forks", { name: "pin-fork" }],
  ["GET", R_ + "/forks", PIN_ + "/forks?per_page=10", undefined],
  ["POST", R_ + "/generate", PIN_ + "/generate", { name: "pin-too" }],
  [
    "POST",
    R_ + "/merge-upstream",
    PIN_ + "/merge-upstream",
    { branch: "main" },
  ],
  ["POST", R_ + "/transfer", PIN_ + "/transfer", { new_owner: "acceptance" }],
  [
    "GET",
    "/api/v3/user/repository_invitations",
    "/api/v3/user/repository_invitations",
    undefined,
  ],
  [
    "PATCH",
    "/api/v3/user/repository_invitations/:invitation_id",
    "/api/v3/user/repository_invitations/" + String(2 ** 22 + 12),
    undefined,
  ],
  [
    "DELETE",
    "/api/v3/user/repository_invitations/:invitation_id",
    "/api/v3/user/repository_invitations/" + String(2 ** 22 + 12),
    undefined,
  ],
  [
    "GET",
    R_ + "/archived-refs",
    PIN_ + "/archived-refs?ref=refs/heads/topic",
    undefined,
  ],
  [
    "GET",
    R_ + "/archived-refs/removed",
    PIN_ + "/archived-refs/removed",
    undefined,
  ],
  [
    "POST",
    R_ + "/archived-refs/removals",
    PIN_ + "/archived-refs/removals",
    { commit: "9".repeat(40) },
  ],
  [
    "GET",
    R_ + "/archived-refs/removals/:id",
    PIN_ + "/archived-refs/removals/1",
    undefined,
  ],
  [
    "POST",
    R_ + "/archived-refs/removals/:id/confirm",
    PIN_ + "/archived-refs/removals/1/confirm",
    undefined,
  ],
  [
    "DELETE",
    R_ + "/archived-refs",
    PIN_ +
      "/archived-refs?archive=refs/archive/heads/topic/19700101T000000Z-41",
    undefined,
  ],
  [
    "DELETE",
    R_ + "/lfs/files/:oid",
    PIN_ + "/lfs/files/" + "a1".repeat(32),
    undefined,
  ],
  ["DELETE", R_ + "/git/refs/*ref", PIN_ + "/git/refs/heads/topic", undefined],
  [
    "POST",
    R_ + "/archived-refs/restore",
    PIN_ + "/archived-refs/restore",
    { archive: "refs/archive/heads/topic/19700101T000000Z-41" },
  ],
  [
    "POST",
    R_ + "/provenance/sessions",
    PIN_ + "/provenance/sessions",
    { commits: [SHA_], session: "https://claude.ai/code/session_01" },
  ],
  ["GET", R_ + "/commits/:ref", PIN_ + "/commits/main?per_page=10", undefined],
  ["GET", R_ + "/provenance/:ref", PIN_ + "/provenance/feature/x", undefined],
  ["GET", R_ + "/commits", PIN_ + "/commits?per_page=2", undefined],
  ["GET", R_ + "/compare/*basehead", PIN_ + "/compare/main...dev", undefined],
  ["GET", R_ + "/blame/*path", PIN_ + "/blame/docs/a.md?ranges=1-2", undefined],
  ["GET", R_ + "/tarball/*ref", PIN_ + "/tarball/main", undefined],
  ["GET", R_ + "/zipball/*ref", PIN_ + "/zipball/main", undefined],
  ["GET", R_ + "/contents/*path", PIN_ + "/contents/docs/a.md", undefined],
  ["GET", R_ + "/readme", PIN_ + "/readme", undefined],
  ["GET", R_ + "/readme/*dir", PIN_ + "/readme/docs", undefined],
  [
    "GET",
    R_ + "/git/trees/:sha",
    PIN_ + "/git/trees/main?recursive=1",
    undefined,
  ],
  ["GET", R_ + "/git/blobs/:sha", PIN_ + "/git/blobs/" + SHA_, undefined],
  ["GET", R_ + "/push-hooks", PIN_ + "/push-hooks?per_page=5", undefined],
  ["GET", R_ + "/tags", PIN_ + "/tags?per_page=2", undefined],
  ["GET", R_ + "/git/refs", PIN_ + "/git/refs", undefined],
  ["GET", R_ + "/git/refs/*ref", PIN_ + "/git/refs/tags/v1", undefined],
  [
    "GET",
    R_ + "/git/matching-refs/*ref",
    PIN_ + "/git/matching-refs/heads/f",
    undefined,
  ],
  ["GET", R_ + "/git/ref/*ref", PIN_ + "/git/ref/heads/main", undefined],
  ["GET", R_ + "/git/commits/:sha", PIN_ + "/git/commits/" + SHA_, undefined],
  [
    "POST",
    R_ + "/git/refs",
    PIN_ + "/git/refs",
    { ref: "refs/heads/topic", sha: SHA_ },
  ],
  [
    "PATCH",
    R_ + "/git/refs/*ref",
    PIN_ + "/git/refs/heads/topic",
    { sha: SHA_, force: true },
  ],
  ["POST", R_ + "/git/blobs", PIN_ + "/git/blobs", { content: "a" }],
  [
    "POST",
    R_ + "/git/trees",
    PIN_ + "/git/trees",
    { tree: [{ path: "a.md", mode: "100644", content: "a" }] },
  ],
  [
    "POST",
    R_ + "/git/commits",
    PIN_ + "/git/commits",
    { message: "m", tree: SHA_, parents: [SHA_] },
  ],
  [
    "POST",
    R_ + "/git/tags",
    PIN_ + "/git/tags",
    { tag: "v1", message: "m", object: SHA_, type: "commit" },
  ],
  ["GET", R_ + "/git/tags/:sha", PIN_ + "/git/tags/" + SHA_, undefined],
  [
    "POST",
    R_ + "/files",
    PIN_ + "/files",
    { message: "x", edits: [{ path: "a.md", content: "a\n", base: null }] },
  ],
  [
    "PUT",
    R_ + "/contents/*path",
    PIN_ + "/contents/docs/a.md",
    { message: "x", content: "YQo=" },
  ],
  [
    "DELETE",
    R_ + "/contents/*path",
    PIN_ + "/contents/docs/a.md",
    { message: "x", sha: SHA_ },
  ],
];

/** A route of the notifications area: the caller's own Inbox. */
const notificationsRoute = (path: string): boolean =>
  /^\/api\/v3\/(notifications|user\/(notices|ready)$|repos\/:owner\/:repo\/notifications$)/.test(
    path,
  );

const N_ = "/api/v3/notifications";

/** The notifications area's routes, each called by a person. */
const NOTIFICATION_CALLS: readonly (readonly [
  string,
  string,
  string,
  unknown,
])[] = [
  ["GET", N_, N_ + "?all=true", undefined],
  ["GET", "/api/v3/user/notices", "/api/v3/user/notices?all=true", undefined],
  ["GET", "/api/v3/user/ready", "/api/v3/user/ready?limit=5", undefined],
  ["GET", N_, N_ + "?wait=5", undefined],
  ["PUT", N_, N_, { last_read_at: "2026-12-15T00:00:00Z" }],
  ["GET", N_ + "/count", N_ + "/count", undefined],
  ["GET", N_ + "/threads/:thread_id", N_ + "/threads/1", undefined],
  ["PATCH", N_ + "/threads/:thread_id", N_ + "/threads/1", undefined],
  ["DELETE", N_ + "/threads/:thread_id", N_ + "/threads/1", undefined],
  [
    "GET",
    N_ + "/threads/:thread_id/subscription",
    N_ + "/threads/1/subscription",
    undefined,
  ],
  [
    "PUT",
    N_ + "/threads/:thread_id/subscription",
    N_ + "/threads/1/subscription",
    { ignored: true },
  ],
  [
    "DELETE",
    N_ + "/threads/:thread_id/subscription",
    N_ + "/threads/1/subscription",
    undefined,
  ],
  [
    "POST",
    N_ + "/deliveries/:delivery_id/ack",
    N_ + "/deliveries/0123456789ab/ack",
    undefined,
  ],
  [
    "POST",
    N_ + "/read",
    N_ + "/read",
    { repo: "acceptance/pin", type: "Issue", number: 1 },
  ],
  ["GET", R_ + "/notifications", PIN_ + "/notifications", undefined],
  ["PUT", R_ + "/notifications", PIN_ + "/notifications", {}],
];

/** Deployments, their statuses and environments. */
const DEPLOYMENT_CALLS: readonly (readonly [
  string,
  string,
  string,
  unknown,
])[] = [
  ["GET", R_ + "/deployments", PIN_ + "/deployments", undefined],
  [
    "POST",
    R_ + "/deployments",
    PIN_ + "/deployments",
    { ref: "main", required_contexts: [] },
  ],
  [
    "GET",
    R_ + "/deployments/:deployment_id",
    PIN_ + "/deployments/1",
    undefined,
  ],
  [
    "DELETE",
    R_ + "/deployments/:deployment_id",
    PIN_ + "/deployments/1",
    undefined,
  ],
  [
    "GET",
    R_ + "/deployments/:deployment_id/statuses",
    PIN_ + "/deployments/1/statuses",
    undefined,
  ],
  [
    "POST",
    R_ + "/deployments/:deployment_id/statuses",
    PIN_ + "/deployments/1/statuses",
    { state: "success" },
  ],
  [
    "GET",
    R_ + "/deployments/:deployment_id/statuses/:status_id",
    PIN_ + "/deployments/1/statuses/1",
    undefined,
  ],
  ["GET", R_ + "/environments", PIN_ + "/environments", undefined],
  [
    "GET",
    R_ + "/environments/:environment_name",
    PIN_ + "/environments/production",
    undefined,
  ],
  [
    "PUT",
    R_ + "/environments/:environment_name",
    PIN_ + "/environments/production",
    {},
  ],
  [
    "DELETE",
    R_ + "/environments/:environment_name",
    PIN_ + "/environments/production",
    undefined,
  ],
  [
    "GET",
    R_ + "/environments/:environment_name/deployment-branch-policies",
    PIN_ + "/environments/production/deployment-branch-policies",
    undefined,
  ],
  [
    "POST",
    R_ + "/environments/:environment_name/deployment-branch-policies",
    PIN_ + "/environments/production/deployment-branch-policies",
    { name: "main" },
  ],
  [
    "GET",
    R_ +
      "/environments/:environment_name/deployment-branch-policies/:branch_policy_id",
    PIN_ + "/environments/production/deployment-branch-policies/1",
    undefined,
  ],
  [
    "PUT",
    R_ +
      "/environments/:environment_name/deployment-branch-policies/:branch_policy_id",
    PIN_ + "/environments/production/deployment-branch-policies/1",
    { name: "main" },
  ],
  [
    "DELETE",
    R_ +
      "/environments/:environment_name/deployment-branch-policies/:branch_policy_id",
    PIN_ + "/environments/production/deployment-branch-policies/1",
    undefined,
  ],
  [
    "GET",
    R_ + "/environments/:environment_name/secrets",
    PIN_ + "/environments/production/secrets",
    undefined,
  ],
  [
    "GET",
    R_ + "/environments/:environment_name/secrets/public-key",
    PIN_ + "/environments/production/secrets/public-key",
    undefined,
  ],
  [
    "GET",
    R_ + "/environments/:environment_name/secrets/:secret_name",
    PIN_ + "/environments/production/secrets/TOKEN",
    undefined,
  ],
  [
    "PUT",
    R_ + "/environments/:environment_name/secrets/:secret_name",
    PIN_ + "/environments/production/secrets/TOKEN",
    { value: "v" },
  ],
  [
    "DELETE",
    R_ + "/environments/:environment_name/secrets/:secret_name",
    PIN_ + "/environments/production/secrets/TOKEN",
    undefined,
  ],
  [
    "GET",
    R_ + "/environments/:environment_name/variables",
    PIN_ + "/environments/production/variables",
    undefined,
  ],
  [
    "POST",
    R_ + "/environments/:environment_name/variables",
    PIN_ + "/environments/production/variables",
    { name: "REGION", value: "eu" },
  ],
  [
    "GET",
    R_ + "/environments/:environment_name/variables/:name",
    PIN_ + "/environments/production/variables/REGION",
    undefined,
  ],
  [
    "PATCH",
    R_ + "/environments/:environment_name/variables/:name",
    PIN_ + "/environments/production/variables/REGION",
    { value: "us" },
  ],
  [
    "DELETE",
    R_ + "/environments/:environment_name/variables/:name",
    PIN_ + "/environments/production/variables/REGION",
    undefined,
  ],
  [
    "GET",
    "/api/v3/repositories/:id/environments/:environment_name/variables",
    "/api/v3/repositories/501/environments/production/variables",
    undefined,
  ],
  [
    "POST",
    "/api/v3/repositories/:id/environments/:environment_name/variables",
    "/api/v3/repositories/501/environments/production/variables",
    { name: "REGION", value: "eu" },
  ],
  [
    "GET",
    "/api/v3/repositories/:id/environments/:environment_name/variables/:name",
    "/api/v3/repositories/501/environments/production/variables/REGION",
    undefined,
  ],
  [
    "PATCH",
    "/api/v3/repositories/:id/environments/:environment_name/variables/:name",
    "/api/v3/repositories/501/environments/production/variables/REGION",
    { value: "us" },
  ],
  [
    "DELETE",
    "/api/v3/repositories/:id/environments/:environment_name/variables/:name",
    "/api/v3/repositories/501/environments/production/variables/REGION",
    undefined,
  ],
  [
    "GET",
    R_ + "/actions/runs/:run_id/pending_deployments",
    PIN_ + "/actions/runs/1/pending_deployments",
    undefined,
  ],
  [
    "POST",
    R_ + "/actions/runs/:run_id/pending_deployments",
    PIN_ + "/actions/runs/1/pending_deployments",
    { environment_ids: [1], state: "approved", comment: "" },
  ],
  [
    "GET",
    R_ + "/actions/runs/:run_id/approvals",
    PIN_ + "/actions/runs/1/approvals",
    undefined,
  ],
];

/** The CI and protection area's routes, each called by a person. */
/** Releases and their assets (an upload's bytes are a JSON body here: its bound is the same). */
const RELEASE_CALLS: readonly (readonly [string, string, string, unknown])[] = [
  ["GET", R_ + "/releases", PIN_ + "/releases", undefined],
  [
    "POST",
    R_ + "/releases",
    PIN_ + "/releases",
    { tag_name: "v1", generate_release_notes: true },
  ],
  [
    "POST",
    R_ + "/releases/generate-notes",
    PIN_ + "/releases/generate-notes",
    { tag_name: "v1" },
  ],
  ["GET", R_ + "/releases/latest", PIN_ + "/releases/latest", undefined],
  ["GET", R_ + "/releases/tags/:tag", PIN_ + "/releases/tags/v1", undefined],
  ["GET", R_ + "/releases/:release_id", PIN_ + "/releases/1", undefined],
  [
    "PATCH",
    R_ + "/releases/:release_id",
    PIN_ + "/releases/1",
    { name: "One" },
  ],
  ["DELETE", R_ + "/releases/:release_id", PIN_ + "/releases/1", undefined],
  [
    "GET",
    R_ + "/releases/:release_id/assets",
    PIN_ + "/releases/1/assets",
    undefined,
  ],
  [
    "POST",
    R_ + "/releases/:release_id/assets",
    PIN_ + "/releases/1/assets?name=a.txt",
    { bytes: "x" },
  ],
  ["POST", R_ + "/images", PIN_ + "/images?alt=A+shot", { bytes: "x" }],
  ["DELETE", R_ + "/images/:id", PIN_ + "/images/img1", undefined],
  [
    "POST",
    R_ + "/releases/:release_id/assets/uploads",
    PIN_ + "/releases/1/assets/uploads?name=big.bin",
    { size: 9 },
  ],
  [
    "PUT",
    R_ + "/releases/assets/:asset_id/parts/:n",
    PIN_ + "/releases/assets/1/parts/1",
    { bytes: "x" },
  ],
  [
    "POST",
    R_ + "/releases/assets/:asset_id/complete",
    PIN_ + "/releases/assets/1/complete",
    { parts: [{ part_number: 1, etag: "e1" }] },
  ],
  [
    "GET",
    R_ + "/releases/assets/:asset_id",
    PIN_ + "/releases/assets/1",
    undefined,
  ],
  [
    "PATCH",
    R_ + "/releases/assets/:asset_id",
    PIN_ + "/releases/assets/1",
    { label: "A" },
  ],
  [
    "DELETE",
    R_ + "/releases/assets/:asset_id",
    PIN_ + "/releases/assets/1",
    undefined,
  ],
];

const CI_CALLS: readonly (readonly [string, string, string, unknown])[] = [
  ["GET", R_ + "/check-runs/:check_run_id", PIN_ + "/check-runs/3", undefined],
  [
    "PATCH",
    R_ + "/check-runs/:check_run_id",
    PIN_ + "/check-runs/3",
    { conclusion: "success" },
  ],
  [
    "GET",
    R_ + "/check-suites/:check_suite_id/check-runs",
    PIN_ + "/check-suites/5/check-runs",
    undefined,
  ],
  [
    "GET",
    R_ + "/commits/:ref/check-annotations",
    PIN_ + "/commits/" + "a".repeat(40) + "/check-annotations",
    undefined,
  ],
  [
    "GET",
    R_ + "/commits/:ref/status",
    PIN_ + "/commits/" + "a".repeat(40) + "/status",
    undefined,
  ],
  [
    "GET",
    R_ + "/commits/:ref/statuses",
    PIN_ + "/commits/" + "a".repeat(40) + "/statuses",
    undefined,
  ],
  [
    "GET",
    R_ + "/commits/:ref/rollup",
    PIN_ + "/commits/" + "a".repeat(40) + "/rollup",
    undefined,
  ],
  [
    "GET",
    R_ + "/actions/commit-states",
    PIN_ + "/actions/commit-states?sha=" + "a".repeat(40),
    undefined,
  ],
  ["GET", R_ + "/actions/artifacts", PIN_ + "/actions/artifacts", undefined],
  [
    "GET",
    R_ + "/actions/runs/:run_id/artifacts",
    PIN_ + "/actions/runs/8/artifacts",
    undefined,
  ],
  [
    "GET",
    R_ + "/actions/artifacts/:artifact_id",
    PIN_ + "/actions/artifacts/12",
    undefined,
  ],
  [
    "DELETE",
    R_ + "/actions/artifacts/:artifact_id",
    PIN_ + "/actions/artifacts/12",
    undefined,
  ],
  [
    "GET",
    R_ + "/actions/artifacts/:artifact_id/:archive_format",
    PIN_ + "/actions/artifacts/12/zip",
    undefined,
  ],
  [
    "GET",
    R_ + "/actions/jobs/:job_id/logs",
    PIN_ + "/actions/jobs/7/logs",
    undefined,
  ],
  [
    "POST",
    R_ + "/actions/jobs/:job_id/rerun",
    PIN_ + "/actions/jobs/7/rerun",
    {},
  ],
  [
    "GET",
    R_ + "/actions/jobs/:job_id/summary",
    PIN_ + "/actions/jobs/7/summary",
    undefined,
  ],
  ["GET", R_ + "/actions/jobs/:job_id", PIN_ + "/actions/jobs/7", undefined],
  ["GET", R_ + "/actions/workflows", PIN_ + "/actions/workflows", undefined],
  [
    "GET",
    R_ + "/actions/workflows/:workflow_id",
    PIN_ + "/actions/workflows/ci.yml",
    undefined,
  ],
  [
    "GET",
    R_ + "/actions/workflows/:workflow_id/runs",
    PIN_ + "/actions/workflows/ci.yml/runs?actor=mona",
    undefined,
  ],
  [
    "GET",
    R_ + "/actions/runs",
    PIN_ + "/actions/runs?status=success",
    undefined,
  ],
  ["GET", R_ + "/actions/runs/:run_id", PIN_ + "/actions/runs/8", undefined],
  ["DELETE", R_ + "/actions/runs/:run_id", PIN_ + "/actions/runs/8", undefined],
  [
    "GET",
    R_ + "/actions/runs/:run_id/jobs",
    PIN_ + "/actions/runs/8/jobs",
    undefined,
  ],
  [
    "GET",
    R_ + "/actions/runs/:run_id/attempts/:attempt_number/jobs",
    PIN_ + "/actions/runs/8/attempts/1/jobs",
    undefined,
  ],
  [
    "POST",
    R_ + "/actions/runs/:run_id/rerun",
    PIN_ + "/actions/runs/8/rerun",
    {},
  ],
  [
    "POST",
    R_ + "/actions/runs/:run_id/rerun-failed-jobs",
    PIN_ + "/actions/runs/8/rerun-failed-jobs",
    {},
  ],
  [
    "POST",
    R_ + "/actions/runs/:run_id/cancel",
    PIN_ + "/actions/runs/8/cancel",
    {},
  ],
  [
    "POST",
    R_ + "/actions/runs/:run_id/approve",
    PIN_ + "/actions/runs/8/approve",
    {},
  ],
  [
    "GET",
    R_ + "/check-suites/:check_suite_id",
    PIN_ + "/check-suites/5",
    undefined,
  ],
  [
    "GET",
    R_ + "/commits/:ref/check-suites",
    PIN_ + "/commits/" + "a".repeat(40) + "/check-suites",
    undefined,
  ],
  [
    "GET",
    R_ + "/actions/jobs/:job_id/logs/live",
    PIN_ + "/actions/jobs/7/logs/live?after=2",
    undefined,
  ],
  [
    "GET",
    R_ + "/actions/runs/:run_id/logs",
    PIN_ + "/actions/runs/8/logs",
    undefined,
  ],
  [
    "GET",
    R_ + "/actions/runs/:run_id/attempts/:attempt_number/logs",
    PIN_ + "/actions/runs/8/attempts/2/logs",
    undefined,
  ],
  ["GET", R_ + "/actions/caches", PIN_ + "/actions/caches", undefined],
  [
    "DELETE",
    R_ + "/actions/caches",
    PIN_ + "/actions/caches?key=npm-",
    undefined,
  ],
  [
    "DELETE",
    R_ + "/actions/caches/:cache_id",
    PIN_ + "/actions/caches/3",
    undefined,
  ],
  [
    "GET",
    R_ + "/actions/cache/usage",
    PIN_ + "/actions/cache/usage",
    undefined,
  ],
  [
    "GET",
    R_ + "/actions/cache/usage-policy",
    PIN_ + "/actions/cache/usage-policy",
    undefined,
  ],
  [
    "PATCH",
    R_ + "/actions/cache/usage-policy",
    PIN_ + "/actions/cache/usage-policy",
    { repo_cache_size_limit_in_gb: 5 },
  ],
  ["GET", R_ + "/actions/secrets", PIN_ + "/actions/secrets", undefined],
  [
    "GET",
    R_ + "/actions/organization-secrets",
    PIN_ + "/actions/organization-secrets",
    undefined,
  ],
  [
    "GET",
    R_ + "/actions/secrets/public-key",
    PIN_ + "/actions/secrets/public-key",
    undefined,
  ],
  [
    "GET",
    R_ + "/actions/secrets/:secret_name",
    PIN_ + "/actions/secrets/TOKEN",
    undefined,
  ],
  [
    "PUT",
    R_ + "/actions/secrets/:secret_name",
    PIN_ + "/actions/secrets/TOKEN",
    { value: "v" },
  ],
  [
    "DELETE",
    R_ + "/actions/secrets/:secret_name",
    PIN_ + "/actions/secrets/TOKEN",
    undefined,
  ],
  [
    "POST",
    R_ + "/mods/try",
    PIN_ + "/mods/try",
    { on: { event: "issues.opened" } },
  ],
  ["GET", R_ + "/mods/secrets", PIN_ + "/mods/secrets", undefined],
  [
    "PUT",
    R_ + "/mods/secrets/:secret_name",
    PIN_ + "/mods/secrets/TOKEN",
    { origins: ["https://hooks.example.com"] },
  ],
  [
    "DELETE",
    R_ + "/mods/secrets/:secret_name",
    PIN_ + "/mods/secrets/TOKEN",
    undefined,
  ],
  ["GET", R_ + "/codespaces/secrets", PIN_ + "/codespaces/secrets", undefined],
  [
    "GET",
    R_ + "/codespaces/organization-secrets",
    PIN_ + "/codespaces/organization-secrets",
    undefined,
  ],
  [
    "GET",
    R_ + "/codespaces/secrets/public-key",
    PIN_ + "/codespaces/secrets/public-key",
    undefined,
  ],
  [
    "GET",
    R_ + "/codespaces/secrets/:secret_name",
    PIN_ + "/codespaces/secrets/TOKEN",
    undefined,
  ],
  [
    "PUT",
    R_ + "/codespaces/secrets/:secret_name",
    PIN_ + "/codespaces/secrets/TOKEN",
    { value: "v" },
  ],
  [
    "DELETE",
    R_ + "/codespaces/secrets/:secret_name",
    PIN_ + "/codespaces/secrets/TOKEN",
    undefined,
  ],
  ["GET", R_ + "/actions/variables", PIN_ + "/actions/variables", undefined],
  [
    "POST",
    R_ + "/actions/variables",
    PIN_ + "/actions/variables",
    { name: "REGION", value: "eu" },
  ],
  [
    "GET",
    R_ + "/actions/variables/:name",
    PIN_ + "/actions/variables/REGION",
    undefined,
  ],
  [
    "PATCH",
    R_ + "/actions/variables/:name",
    PIN_ + "/actions/variables/REGION",
    { value: "us" },
  ],
  [
    "DELETE",
    R_ + "/actions/variables/:name",
    PIN_ + "/actions/variables/REGION",
    undefined,
  ],
  [
    "GET",
    R_ + "/actions/permissions/access",
    PIN_ + "/actions/permissions/access",
    undefined,
  ],
  [
    "PUT",
    R_ + "/actions/permissions/access",
    PIN_ + "/actions/permissions/access",
    { access_level: "none" },
  ],
  [
    "GET",
    R_ + "/actions/permissions/artifact-and-log-retention",
    PIN_ + "/actions/permissions/artifact-and-log-retention",
    undefined,
  ],
  [
    "PUT",
    R_ + "/actions/permissions/artifact-and-log-retention",
    PIN_ + "/actions/permissions/artifact-and-log-retention",
    { days: 30 },
  ],
  [
    "POST",
    R_ + "/actions/workflows/:workflow_id/dispatches",
    PIN_ + "/actions/workflows/ci.yml/dispatches",
    { ref: "main" },
  ],
  [
    "PUT",
    R_ + "/actions/workflows/:workflow_id/enable",
    PIN_ + "/actions/workflows/ci.yml/enable",
    undefined,
  ],
  [
    "PUT",
    R_ + "/actions/workflows/:workflow_id/disable",
    PIN_ + "/actions/workflows/ci.yml/disable",
    undefined,
  ],
  [
    "GET",
    R_ + "/commits/:ref/check-runs",
    PIN_ + "/commits/" + SHA_ + "/check-runs",
    undefined,
  ],
  [
    "POST",
    R_ + "/check-runs",
    PIN_ + "/check-runs",
    { name: "gate", head_sha: SHA_ },
  ],
  [
    "GET",
    R_ + "/check-runs/:check_run_id/annotations",
    PIN_ + "/check-runs/3/annotations",
    undefined,
  ],
  [
    "POST",
    R_ + "/statuses/:sha",
    PIN_ + "/statuses/" + SHA_,
    { state: "success", context: "ci" },
  ],
  [
    "PUT",
    R_ + "/branches/:branch/protection",
    PIN_ + "/branches/main/protection",
    {
      required_pull_request_reviews: {
        bypass_pull_request_allowances: { users: ["mona"] },
      },
      enforce_admins: true,
      restrictions: null,
    },
  ],
  [
    "GET",
    R_ + "/branches/:branch/protection",
    PIN_ + "/branches/main/protection",
    undefined,
  ],
  ["GET", R_ + "/branches", PIN_ + "/branches?per_page=2", undefined],
  ["GET", R_ + "/branches/*branch", PIN_ + "/branches/release/1", undefined],
  [
    "GET",
    R_ + "/rules/branches/*branch",
    PIN_ + "/rules/branches/main",
    undefined,
  ],
  ["GET", R_ + "/rulesets", PIN_ + "/rulesets", undefined],
  ["GET", R_ + "/rulesets/:ruleset_id", PIN_ + "/rulesets/1", undefined],
  [
    "DELETE",
    R_ + "/branches/:branch/protection",
    PIN_ + "/branches/main/protection",
    undefined,
  ],
  // Rulesets' writes at their worst: the default branch named by GitHub's alias (a read of the
  // repository), then moved to a pattern of its own (the old one deleted), then deleted.
  [
    "POST",
    R_ + "/rulesets",
    PIN_ + "/rulesets",
    {
      name: "queue",
      enforcement: "active",
      conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
      rules: [{ type: "deletion" }],
    },
  ],
  [
    "PUT",
    R_ + "/rulesets/:ruleset_id",
    PIN_ + "/rulesets/" + String(Branches.rulesetId(501, { number: 1 })),
    {
      conditions: { ref_name: { include: ["refs/heads/rel/*"], exclude: [] } },
      rules: [{ type: "non_fast_forward" }],
    },
  ],
  [
    "DELETE",
    R_ + "/rulesets/:ruleset_id",
    PIN_ + "/rulesets/" + String(Branches.rulesetId(501, { number: 1 })),
    undefined,
  ],
];

/** The pulls area's routes (POST /pulls has its own case), each called by a person. */
const PULL_CALLS: readonly (readonly [string, string, string, unknown])[] = [
  [
    "GET",
    R_ + "/commits/:commit_sha/pulls",
    PIN_ + "/commits/" + "a".repeat(40) + "/pulls",
    undefined,
  ],
  ["GET", R_ + "/pulls", PIN_ + "/pulls?state=all", undefined],
  ["GET", R_ + "/pulls/:number", PIN_ + "/pulls/5", undefined],
  ["PATCH", R_ + "/pulls/:number", PIN_ + "/pulls/5", { body: "b" }],
  [
    "PUT",
    R_ + "/pulls/:number/merge",
    PIN_ + "/pulls/5/merge",
    { merge_method: "squash" },
  ],
  [
    "PUT",
    R_ + "/pulls/:number/update-branch",
    PIN_ + "/pulls/5/update-branch",
    {},
  ],
  [
    "POST",
    R_ + "/pulls/:number/reviews",
    PIN_ + "/pulls/5/reviews",
    {
      event: "COMMENT",
      body: "b",
      comments: [{ path: "a", line: 1, body: "c" }],
    },
  ],
  ["GET", R_ + "/pulls/:number/reviews", PIN_ + "/pulls/5/reviews", undefined],
  [
    "GET",
    R_ + "/pulls/:number/comments",
    PIN_ + "/pulls/5/comments",
    undefined,
  ],
  [
    "POST",
    R_ + "/pulls/:number/comments",
    PIN_ + "/pulls/5/comments",
    { body: "b", path: "a", line: 1 },
  ],
  [
    "POST",
    R_ + "/pulls/:number/comments/:comment_id/replies",
    PIN_ + "/pulls/5/comments/7/replies",
    { body: "b" },
  ],
  ["PUT", R_ + "/pulls/:number/queue", PIN_ + "/pulls/5/queue", {}],
  ["DELETE", R_ + "/pulls/:number/queue", PIN_ + "/pulls/5/queue", undefined],
  ["GET", R_ + "/pulls/comments", PIN_ + "/pulls/comments", undefined],
  [
    "GET",
    R_ + "/pulls/comments/:comment_id",
    PIN_ + "/pulls/comments/7",
    undefined,
  ],
  ["GET", R_ + "/pulls/:number/merge", PIN_ + "/pulls/5/merge", undefined],
  [
    "GET",
    R_ + "/pulls/:number/requested_reviewers",
    PIN_ + "/pulls/5/requested_reviewers",
    undefined,
  ],
  [
    "POST",
    R_ + "/pulls/:number/requested_reviewers",
    PIN_ + "/pulls/5/requested_reviewers",
    { reviewers: ["hubot"] },
  ],
  [
    "DELETE",
    R_ + "/pulls/:number/requested_reviewers",
    PIN_ + "/pulls/5/requested_reviewers",
    { reviewers: ["hubot"] },
  ],
  [
    "GET",
    R_ + "/pulls/:number/reviews/:review_id",
    PIN_ + "/pulls/5/reviews/3",
    undefined,
  ],
  [
    "GET",
    R_ + "/pulls/:number/reviews/:review_id/comments",
    PIN_ + "/pulls/5/reviews/3/comments",
    undefined,
  ],
  [
    "GET",
    R_ + "/pulls/:number/threads/:thread_id",
    PIN_ + "/pulls/5/threads/7",
    undefined,
  ],
  ["GET", R_ + "/pulls/:number/files", PIN_ + "/pulls/5/files", undefined],
  [
    "POST",
    R_ + "/pulls/:number/reviews/:review_id/events",
    PIN_ + "/pulls/5/reviews/4/events",
    { event: "COMMENT", body: "b" },
  ],
  [
    "PUT",
    R_ + "/pulls/:number/reviews/:review_id",
    PIN_ + "/pulls/5/reviews/3",
    { body: "b" },
  ],
  [
    "DELETE",
    R_ + "/pulls/:number/reviews/:review_id",
    PIN_ + "/pulls/5/reviews/4",
    undefined,
  ],
  [
    "PUT",
    R_ + "/pulls/:number/reviews/:review_id/dismissals",
    PIN_ + "/pulls/5/reviews/3/dismissals",
    { message: "Stale." },
  ],
  [
    "POST",
    R_ + "/pulls/:number/reviews/:review_id/comments",
    PIN_ + "/pulls/5/reviews/4/comments",
    { body: "b", path: "a", line: 1 },
  ],
  [
    "PATCH",
    R_ + "/pulls/comments/:comment_id",
    PIN_ + "/pulls/comments/7",
    { body: "b" },
  ],
  [
    "DELETE",
    R_ + "/pulls/comments/:comment_id",
    PIN_ + "/pulls/comments/7",
    undefined,
  ],
  [
    "GET",
    R_ + "/pulls/comments/:comment_id/reactions",
    PIN_ + "/pulls/comments/7/reactions",
    undefined,
  ],
  [
    "POST",
    R_ + "/pulls/comments/:comment_id/reactions",
    PIN_ + "/pulls/comments/7/reactions",
    { content: "heart" },
  ],
  [
    "DELETE",
    R_ + "/pulls/comments/:comment_id/reactions/:reaction_id",
    PIN_ + "/pulls/comments/7/reactions/8",
    undefined,
  ],
  ["GET", R_ + "/pulls/:number/threads", PIN_ + "/pulls/5/threads", undefined],
  [
    "PUT",
    R_ + "/pulls/:number/threads/:thread_id/resolution",
    PIN_ + "/pulls/5/threads/7/resolution",
    undefined,
  ],
  [
    "DELETE",
    R_ + "/pulls/:number/threads/:thread_id/resolution",
    PIN_ + "/pulls/5/threads/7/resolution",
    undefined,
  ],
  [
    "POST",
    R_ + "/pulls/:number/suggestions",
    PIN_ + "/pulls/5/suggestions",
    { comments: [7] },
  ],
  [
    "PUT",
    R_ + "/pulls/:number/auto-merge",
    PIN_ + "/pulls/5/auto-merge",
    { merge_method: "squash" },
  ],
  [
    "DELETE",
    R_ + "/pulls/:number/auto-merge",
    PIN_ + "/pulls/5/auto-merge",
    undefined,
  ],
  ["GET", R_ + "/pulls/:number/commits", PIN_ + "/pulls/5/commits", undefined],
  ["GET", R_ + "/merge-queue", PIN_ + "/merge-queue?branch=main", undefined],
];

/** The issues area's routes, each called by a person on acceptance/pin. */
const ISSUE_CALLS: readonly (readonly [string, string, string, unknown])[] = [
  [
    "POST",
    "/api/v3/repos/:owner/:repo/issues",
    "/api/v3/repos/acceptance/pin/issues",
    { title: "t", assignees: ["mona", "mona/scout"] },
  ],
  [
    "GET",
    "/api/v3/repos/:owner/:repo/issues/:number",
    "/api/v3/repos/acceptance/pin/issues/1",
    undefined,
  ],
  [
    "PATCH",
    "/api/v3/repos/:owner/:repo/issues/:number",
    "/api/v3/repos/acceptance/pin/issues/1",
    { state: "closed" },
  ],
  [
    "GET",
    "/api/v3/repos/:owner/:repo/issues/:number/comments",
    "/api/v3/repos/acceptance/pin/issues/1/comments",
    undefined,
  ],
  [
    "POST",
    "/api/v3/repos/:owner/:repo/issues/:number/comments",
    "/api/v3/repos/acceptance/pin/issues/1/comments",
    { body: "b" },
  ],
  [
    "POST",
    "/api/v3/repos/:owner/:repo/issues/:number/reactions",
    "/api/v3/repos/acceptance/pin/issues/1/reactions",
    { content: "rocket" },
  ],
  [
    "POST",
    "/api/v3/repos/:owner/:repo/issues/comments/:comment_id/reactions",
    "/api/v3/repos/acceptance/pin/issues/comments/1/reactions",
    { content: "heart" },
  ],
  [
    "POST",
    "/api/v3/repos/:owner/:repo/labels",
    "/api/v3/repos/acceptance/pin/labels",
    { name: "bug" },
  ],
  [
    "POST",
    "/api/v3/repos/:owner/:repo/milestones",
    "/api/v3/repos/acceptance/pin/milestones",
    { title: "v1" },
  ],
  [
    "GET",
    R_ + "/issues",
    PIN_ + "/issues?assignee=mona&creator=mona/scout&mentioned=octo",
    undefined,
  ],
  ["GET", R_ + "/issues/comments", PIN_ + "/issues/comments", undefined],
  [
    "GET",
    R_ + "/issues/comments/:comment_id",
    PIN_ + "/issues/comments/1",
    undefined,
  ],
  [
    "PATCH",
    R_ + "/issues/comments/:comment_id",
    PIN_ + "/issues/comments/1",
    { body: "b" },
  ],
  [
    "DELETE",
    R_ + "/issues/comments/:comment_id",
    PIN_ + "/issues/comments/1",
    undefined,
  ],
  [
    "PUT",
    R_ + "/issues/comments/:comment_id/pin",
    PIN_ + "/issues/comments/1/pin",
    undefined,
  ],
  [
    "DELETE",
    R_ + "/issues/comments/:comment_id/pin",
    PIN_ + "/issues/comments/1/pin",
    undefined,
  ],
  [
    "GET",
    R_ + "/issues/comments/:comment_id/reactions",
    PIN_ + "/issues/comments/1/reactions",
    undefined,
  ],
  [
    "DELETE",
    R_ + "/issues/comments/:comment_id/reactions/:reaction_id",
    PIN_ + "/issues/comments/1/reactions/9",
    undefined,
  ],
  [
    "GET",
    R_ + "/issues/:number/reactions",
    PIN_ + "/issues/1/reactions",
    undefined,
  ],
  [
    "DELETE",
    R_ + "/issues/:number/reactions/:reaction_id",
    PIN_ + "/issues/1/reactions/9",
    undefined,
  ],
  ["GET", R_ + "/issues/:number/labels", PIN_ + "/issues/1/labels", undefined],
  [
    "POST",
    R_ + "/issues/:number/labels",
    PIN_ + "/issues/1/labels",
    { labels: ["bug"] },
  ],
  [
    "PUT",
    R_ + "/issues/:number/labels",
    PIN_ + "/issues/1/labels",
    { labels: ["bug"] },
  ],
  [
    "DELETE",
    R_ + "/issues/:number/labels",
    PIN_ + "/issues/1/labels",
    undefined,
  ],
  [
    "DELETE",
    R_ + "/issues/:number/labels/:name",
    PIN_ + "/issues/1/labels/bug",
    undefined,
  ],
  [
    "POST",
    R_ + "/issues/:number/assignees",
    PIN_ + "/issues/1/assignees",
    { assignees: ["mona", "mona/scout"] },
  ],
  [
    "DELETE",
    R_ + "/issues/:number/assignees",
    PIN_ + "/issues/1/assignees",
    { assignees: ["mona"] },
  ],
  [
    "GET",
    R_ + "/issues/:number/sub_issues",
    PIN_ + "/issues/1/sub_issues",
    undefined,
  ],
  [
    "POST",
    R_ + "/issues/:number/sub_issues",
    PIN_ + "/issues/1/sub_issues",
    { sub_issue_id: issueId(501, 2) },
  ],
  [
    "DELETE",
    R_ + "/issues/:number/sub_issue",
    PIN_ + "/issues/1/sub_issue",
    { sub_issue_id: issueId(501, 2) },
  ],
  [
    "PATCH",
    R_ + "/issues/:number/sub_issues/priority",
    PIN_ + "/issues/1/sub_issues/priority",
    { sub_issue_id: issueId(501, 2), before_id: issueId(501, 3) },
  ],
  [
    "GET",
    R_ + "/issues/:number/dependencies/blocked_by",
    PIN_ + "/issues/1/dependencies/blocked_by",
    undefined,
  ],
  [
    "GET",
    R_ + "/issues/:number/dependencies/blocking",
    PIN_ + "/issues/1/dependencies/blocking",
    undefined,
  ],
  [
    "POST",
    R_ + "/issues/:number/dependencies/blocked_by",
    PIN_ + "/issues/1/dependencies/blocked_by",
    { issue_id: issueId(501, 2) },
  ],
  [
    "DELETE",
    R_ + "/issues/:number/dependencies/blocked_by/:issue_id",
    PIN_ + "/issues/1/dependencies/blocked_by/" + String(issueId(501, 2)),
    undefined,
  ],
  ["GET", R_ + "/issues/:number/parent", PIN_ + "/issues/2/parent", undefined],
  [
    "PUT",
    R_ + "/issues/:number/lock",
    PIN_ + "/issues/1/lock",
    { lock_reason: "spam" },
  ],
  ["DELETE", R_ + "/issues/:number/lock", PIN_ + "/issues/1/lock", undefined],
  ["GET", R_ + "/issues/:number/events", PIN_ + "/issues/1/events", undefined],
  ["GET", R_ + "/issues/:number/spend", PIN_ + "/issues/1/spend", undefined],
  [
    "GET",
    R_ + "/issues/:number/timeline",
    PIN_ + "/issues/1/timeline",
    undefined,
  ],
  ["GET", R_ + "/labels", PIN_ + "/labels", undefined],
  ["GET", R_ + "/labels/:name", PIN_ + "/labels/bug", undefined],
  ["PATCH", R_ + "/labels/:name", PIN_ + "/labels/bug", { new_name: "defect" }],
  ["DELETE", R_ + "/labels/:name", PIN_ + "/labels/bug", undefined],
  ["GET", R_ + "/milestones", PIN_ + "/milestones?state=all", undefined],
  ["GET", R_ + "/milestones/:number", PIN_ + "/milestones/1", undefined],
  [
    "PATCH",
    R_ + "/milestones/:number",
    PIN_ + "/milestones/1",
    { state: "closed" },
  ],
  ["DELETE", R_ + "/milestones/:number", PIN_ + "/milestones/1", undefined],
  ["GET", R_ + "/assignees", PIN_ + "/assignees", undefined],
  [
    "GET",
    R_ + "/assignees/:assignee",
    PIN_ + "/assignees/mona/scout",
    undefined,
  ],
];

const PRINCIPAL_CALLS: readonly (readonly [string, string, unknown])[] = [
  ["/api/v3/admin/users", "/api/v3/admin/users", { login: "octo" }],
  [
    "/api/v3/admin/users/:username/authorizations",
    "/api/v3/admin/users/mona/authorizations",
    { scopes: ["repo"], note: "seed" },
  ],
  [
    "/api/v3/admin/organizations",
    "/api/v3/admin/organizations",
    { login: "acme" },
  ],
  [
    "/api/v3/user/agents",
    "/api/v3/user/agents",
    {
      name: "scout",
      repositories: ["acceptance/pin"],
    },
  ],
  [
    "/api/v3/orgs/:org/agents",
    "/api/v3/orgs/acceptance/agents",
    {
      name: "builder",
      repositories: ["acceptance/pin"],
    },
  ],
  [
    "/api/v3/agents/:owner/:name/revoke",
    "/api/v3/agents/acceptance/w/revoke",
    undefined,
  ],
  [
    "/api/v3/agents/:owner/:name/restore",
    "/api/v3/agents/acceptance/w/restore",
    undefined,
  ],
  [
    "/api/v3/agents/:owner/:name/token",
    "/api/v3/agents/acceptance/w/token",
    undefined,
  ],
  [
    "/api/v3/search/index/:owner/:repo",
    "/api/v3/search/index/acceptance/pin",
    undefined,
  ],
  ["/api/v3/users/:agent/retire", "/api/v3/users/acceptance/w/retire", {}],
  [
    "/api/v3/users/:agent/reassign",
    "/api/v3/users/acceptance/w/reassign",
    { to: "acceptance/v" },
  ],
];

/** Each REST route, and a path that reaches it. */
const REST_PATHS: readonly (readonly [string, string])[] = [
  ["/api/v3", "/api/v3"],
  [
    "/api/v3/agents/:owner/:name/may_start",
    "/api/v3/agents/acceptance/w/may_start",
  ],
  ["/api/v3/user", "/api/v3/user"],
  ["/api/v3/user/plan", "/api/v3/user/plan"],
  ["/api/v3/users/:username", "/api/v3/users/mona"],
  ["/api/v3/apps/:slug", "/api/v3/apps/agent-programs-2u-1"],
  ["/api/v3/users/:username/repos", "/api/v3/users/mona/repos"],
  ["/api/v3/user/repos", "/api/v3/user/repos"],
  ["/api/v3/user/orgs", "/api/v3/user/orgs"],
  ["/api/v3/orgs/:org", "/api/v3/orgs/acceptance"],
  ["/api/v3/orgs/:org/repos", "/api/v3/orgs/acceptance/repos"],
  ["/api/v3/orgs/:org/members", "/api/v3/orgs/acceptance/members"],
  [
    "/api/v3/orgs/:org/public_members",
    "/api/v3/orgs/acceptance/public_members",
  ],
  [
    "/api/v3/orgs/:org/public_members/:username",
    "/api/v3/orgs/acceptance/public_members/mona",
  ],
  ["/api/v3/orgs/:org/teams", "/api/v3/orgs/acceptance/teams"],
  [
    "/api/v3/orgs/:org/members/:username",
    "/api/v3/orgs/acceptance/members/mona",
  ],
  [
    "/api/v3/orgs/:org/memberships/:username",
    "/api/v3/orgs/acceptance/memberships/mona",
  ],
  ["/api/v3/orgs/:org/teams/:team_slug", "/api/v3/orgs/acceptance/teams/core"],
  [
    "/api/v3/orgs/:org/teams/:team_slug/members",
    "/api/v3/orgs/acceptance/teams/core/members",
  ],
  [
    "/api/v3/orgs/:org/teams/:team_slug/memberships/:username",
    "/api/v3/orgs/acceptance/teams/core/memberships/mona",
  ],
  ["/api/v3/repos/:owner/:repo", "/api/v3/repos/acceptance/pin"],
  ["/api/v3/repositories/:id", "/api/v3/repositories/501"],
  ["/api/v3/licenses", "/api/v3/licenses?featured=true"],
  ["/api/v3/licenses/:license", "/api/v3/licenses/mit"],
  ["/api/v3/gitignore/templates", "/api/v3/gitignore/templates"],
  ["/api/v3/gitignore/templates/:name", "/api/v3/gitignore/templates/Node"],
  ["/api/v3/meta", "/api/v3/meta"],
  ["/api/v3/rate_limit", "/api/v3/rate_limit"],
  // Five repositories, each one call: the bound's worst.
  [
    "/api/v3/search/code",
    "/api/v3/search/code?q=wrap+repo:a/b+repo:a/c+repo:a/d+repo:a/e+repo:a/f",
  ],
  [
    "/api/v3/search/commits",
    "/api/v3/search/commits?q=wrap+repo:a/b+repo:a/c+repo:a/d+repo:a/e+repo:a/f",
  ],
  [
    "/api/v3/search/index/:owner/:repo",
    "/api/v3/search/index/acceptance/atlas",
  ],
  // A login and a repository named: every call the search makes.
  [
    "/api/v3/search/issues",
    "/api/v3/search/issues?q=wrap+author:mona+repo:acceptance/pin",
  ],
  ["/api/v3/search/repositories", "/api/v3/search/repositories?q=pin"],
  ["/api/v3/search/wikis", "/api/v3/search/wikis?q=pin"],
];

/** An organization backed up and restored (admin/admin-orgs.ts), each as a site administrator outside the org asks it. */
const ORG_PEOPLE_CASES: readonly Case[] = (
  [
    [
      "POST",
      "/api/admin/orgs",
      "/api/admin/orgs",
      { login: "octo", baseRole: "admin" },
    ],
    [
      "GET",
      "/api/admin/orgs/:org/members",
      "/api/admin/orgs/acceptance/members?after=1",
      undefined,
    ],
    [
      "GET",
      "/api/admin/orgs/:org/teams",
      "/api/admin/orgs/acceptance/teams?after=1",
      undefined,
    ],
    [
      "GET",
      "/api/admin/orgs/:org/teams/:slug/members",
      "/api/admin/orgs/acceptance/teams/core/members?after=1",
      undefined,
    ],
    [
      "POST",
      "/api/admin/orgs/:org/teams",
      "/api/admin/orgs/acceptance/teams",
      { name: "Core", slug: "core-2" },
    ],
    [
      "PUT",
      "/api/admin/orgs/:org/teams/:slug/members/:login",
      "/api/admin/orgs/acceptance/teams/core/members/mona",
      { role: "maintainer" },
    ],
    [
      "PUT",
      "/api/admin/orgs/:org/teams/:slug/repos/:repo",
      "/api/admin/orgs/acceptance/teams/core/repos/pin",
      { role: "write" },
    ],
    [
      "PUT",
      "/api/admin/orgs/:org/members/:login",
      "/api/admin/orgs/acceptance/members/mona",
      { role: "member" },
    ],
    [
      "GET",
      "/api/admin/orgs/without-owner",
      "/api/admin/orgs/without-owner",
      undefined,
    ],
    [
      "GET",
      "/api/admin/accounts/:login/owns-alone",
      "/api/admin/accounts/mona/owns-alone",
      undefined,
    ],
    [
      "GET",
      "/api/v3/orgs/:org/audit-log",
      "/api/v3/orgs/acceptance/audit-log?what=role&why=repository-made",
      undefined,
    ],
  ] as const
).map(([method, route, path, body]): Case => ({
  method,
  route,
  name: "a site administrator outside the org",
  exact: false,
  async run() {
    const w = fakeWorld();
    await call(w, method, path, {
      auth: "Bearer " + w.accounts.admin.token,
      body,
    });
    return w;
  },
}));

/** GitHub's org writes and owner reads (rest/org-v3-ops.ts): each route, a path, a body, its bound. */
const ORG_V3: readonly (readonly [string, string, string, unknown, number])[] =
  [
    [
      "GET",
      "/api/v3/user/blocks",
      "/api/v3/user/blocks",
      undefined,
      BlocksOps.BOUNDS.listBlocks,
    ],
    [
      "GET",
      "/api/v3/user/blocks/:username",
      "/api/v3/user/blocks/mona",
      undefined,
      BlocksOps.BOUNDS.block,
    ],
    [
      "PUT",
      "/api/v3/user/blocks/:username",
      "/api/v3/user/blocks/mona",
      undefined,
      BlocksOps.BOUNDS.block,
    ],
    [
      "DELETE",
      "/api/v3/user/blocks/:username",
      "/api/v3/user/blocks/mona",
      undefined,
      BlocksOps.BOUNDS.block,
    ],
    [
      "GET",
      "/api/v3/orgs/:org/blocks",
      "/api/v3/orgs/acceptance/blocks",
      undefined,
      BlocksOps.BOUNDS.listBlocks,
    ],
    [
      "GET",
      "/api/v3/orgs/:org/blocks/:username",
      "/api/v3/orgs/acceptance/blocks/mona",
      undefined,
      BlocksOps.BOUNDS.block,
    ],
    [
      "PUT",
      "/api/v3/orgs/:org/blocks/:username",
      "/api/v3/orgs/acceptance/blocks/mona",
      undefined,
      BlocksOps.BOUNDS.block,
    ],
    [
      "DELETE",
      "/api/v3/orgs/:org/blocks/:username",
      "/api/v3/orgs/acceptance/blocks/mona",
      undefined,
      BlocksOps.BOUNDS.block,
    ],
    [
      "PATCH",
      "/api/v3/orgs/:org",
      "/api/v3/orgs/acceptance",
      { default_repository_permission: "read" },
      OrgV3.BOUNDS.patchOrg,
    ],
    [
      "DELETE",
      "/api/v3/orgs/:org",
      "/api/v3/orgs/acceptance",
      undefined,
      OrgV3.BOUNDS.deleteOrg,
    ],
    [
      "POST",
      "/api/v3/orgs/:org/restore",
      "/api/v3/orgs/gone/restore",
      undefined,
      OrgV3.BOUNDS.restoreOrg,
    ],
    [
      "GET",
      "/api/v3/orgs/:org/plan",
      "/api/v3/orgs/acceptance/plan",
      undefined,
      OrgV3.BOUNDS.orgPlan,
    ],
    [
      "GET",
      "/api/v3/user/machine-time",
      "/api/v3/user/machine-time",
      undefined,
      MachineTimeOps.BOUNDS.user,
    ],
    [
      "PUT",
      "/api/v3/user/machine-time",
      "/api/v3/user/machine-time",
      { limit_usd: 20 },
      MachineTimeOps.BOUNDS.user,
    ],
    [
      "GET",
      "/api/v3/orgs/:org/machine-time",
      "/api/v3/orgs/acceptance/machine-time",
      undefined,
      MachineTimeOps.BOUNDS.org,
    ],
    [
      "PUT",
      "/api/v3/orgs/:org/machine-time",
      "/api/v3/orgs/acceptance/machine-time",
      { limit_usd: null },
      MachineTimeOps.BOUNDS.org,
    ],
    [
      "GET",
      "/api/v3/orgs/:org/issue-types",
      "/api/v3/orgs/acceptance/issue-types",
      undefined,
      OrgV3.BOUNDS.issueTypes,
    ],
    [
      "POST",
      "/api/v3/orgs/:org/issue-types",
      "/api/v3/orgs/acceptance/issue-types",
      { name: "Epic", is_enabled: true, color: "purple" },
      OrgV3.BOUNDS.postIssueType,
    ],
    [
      "PUT",
      "/api/v3/orgs/:org/issue-types/:issue_type_id",
      "/api/v3/orgs/acceptance/issue-types/1",
      { name: "Chore", is_enabled: false },
      OrgV3.BOUNDS.putIssueType,
    ],
    [
      "DELETE",
      "/api/v3/orgs/:org/issue-types/:issue_type_id",
      "/api/v3/orgs/acceptance/issue-types/1",
      undefined,
      OrgV3.BOUNDS.deleteIssueType,
    ],
    [
      "GET",
      "/api/v3/orgs/:org/codespaces",
      "/api/v3/orgs/acceptance/codespaces",
      undefined,
      OrgCodespacesList.BOUNDS.list,
    ],
    [
      "GET",
      "/api/v3/orgs/:org/members/:username/codespaces",
      "/api/v3/orgs/acceptance/members/mona/codespaces",
      undefined,
      OrgCodespacesList.BOUNDS.list,
    ],
    [
      "POST",
      "/api/v3/orgs/:org/members/:username/codespaces/:codespace_name/stop",
      "/api/v3/orgs/acceptance/members/mona/codespaces/codespace-12/stop",
      undefined,
      OrgCodespacesList.BOUNDS.stop,
    ],
    [
      "GET",
      "/api/v3/orgs/:org/codespaces/access",
      "/api/v3/orgs/acceptance/codespaces/access",
      undefined,
      OrgCodespaces.BOUNDS.getAccess,
    ],
    [
      "PUT",
      "/api/v3/orgs/:org/codespaces/access",
      "/api/v3/orgs/acceptance/codespaces/access",
      { visibility: "selected_members", selected_usernames: ["mona"] },
      OrgCodespaces.BOUNDS.putAccess,
    ],
    [
      "POST",
      "/api/v3/orgs/:org/codespaces/access/selected_users",
      "/api/v3/orgs/acceptance/codespaces/access/selected_users",
      { selected_usernames: ["mona"] },
      OrgCodespaces.BOUNDS.changeUsers,
    ],
    [
      "DELETE",
      "/api/v3/orgs/:org/codespaces/access/selected_users",
      "/api/v3/orgs/acceptance/codespaces/access/selected_users",
      { selected_usernames: ["mona"] },
      OrgCodespaces.BOUNDS.changeUsers,
    ],
    [
      "PUT",
      "/api/v3/orgs/:org/memberships/:username",
      "/api/v3/orgs/acceptance/memberships/mona",
      { role: "admin" },
      OrgV3.BOUNDS.putMembership,
    ],
    [
      "DELETE",
      "/api/v3/orgs/:org/members/:username",
      "/api/v3/orgs/acceptance/members/mona",
      undefined,
      OrgV3.BOUNDS.deleteMember,
    ],
    [
      "PUT",
      "/api/v3/orgs/:org/public_members/:username",
      "/api/v3/orgs/acceptance/public_members/mona",
      undefined,
      OrgV3.BOUNDS.setPublicMember,
    ],
    [
      "DELETE",
      "/api/v3/orgs/:org/public_members/:username",
      "/api/v3/orgs/acceptance/public_members/mona",
      undefined,
      OrgV3.BOUNDS.setPublicMember,
    ],
    [
      "PUT",
      "/api/v3/orgs/:org/outside_collaborators/:username",
      "/api/v3/orgs/acceptance/outside_collaborators/mona",
      undefined,
      OrgV3.BOUNDS.putOutsideCollaborator,
    ],
    [
      "DELETE",
      "/api/v3/orgs/:org/memberships/:username",
      "/api/v3/orgs/acceptance/memberships/mona%2Fscout",
      undefined,
      OrgV3.BOUNDS.deleteMember,
    ],
    [
      "POST",
      "/api/v3/orgs/:org/teams",
      "/api/v3/orgs/acceptance/teams",
      { name: "Docs" },
      OrgV3.BOUNDS.postTeam,
    ],
    [
      "PATCH",
      "/api/v3/orgs/:org/teams/:team_slug",
      "/api/v3/orgs/acceptance/teams/core",
      { name: "Docs" },
      OrgV3.BOUNDS.patchTeam,
    ],
    [
      "DELETE",
      "/api/v3/orgs/:org/teams/:team_slug",
      "/api/v3/orgs/acceptance/teams/core",
      undefined,
      OrgV3.BOUNDS.deleteTeam,
    ],
    [
      "PUT",
      "/api/v3/orgs/:org/teams/:team_slug/memberships/:username",
      "/api/v3/orgs/acceptance/teams/core/memberships/mona",
      undefined,
      OrgV3.BOUNDS.putTeamMembership,
    ],
    [
      "DELETE",
      "/api/v3/orgs/:org/teams/:team_slug",
      "/api/v3/orgs/acceptance/teams/core",
      undefined,
      OrgV3.BOUNDS.deleteTeam,
    ],
    [
      "DELETE",
      "/api/v3/orgs/:org/teams/:team_slug/memberships/:username",
      "/api/v3/orgs/acceptance/teams/core/memberships/mona",
      undefined,
      OrgV3.BOUNDS.deleteTeamMembership,
    ],
    [
      "GET",
      "/api/v3/orgs/:org/teams/:team_slug/repos",
      "/api/v3/orgs/acceptance/teams/core/repos",
      undefined,
      OrgV3.BOUNDS.teamRepos,
    ],
    [
      "PATCH",
      "/api/v3/orgs/:org/agents/:name",
      "/api/v3/orgs/acceptance/agents/deployer",
      { rate_limit: { core: 1000 } },
      OrgV3.BOUNDS.patchOrgAgent,
    ],
    [
      "GET",
      "/api/v3/orgs/:org/agents",
      "/api/v3/orgs/octo-org/agents",
      undefined,
      OrgV3.BOUNDS.orgAgents,
    ],
    [
      "GET",
      "/api/v3/users/:agent/repository_invitations",
      "/api/v3/users/mona%2Fscout/repository_invitations",
      undefined,
      OrgV3.BOUNDS.agentInvitations,
    ],
    [
      "GET",
      "/api/v3/orgs/:org/invitations",
      "/api/v3/orgs/acceptance/invitations",
      undefined,
      OrgV3.BOUNDS.orgInvitations,
    ],
    [
      "DELETE",
      "/api/v3/orgs/:org/invitations/:invitation_id",
      "/api/v3/orgs/acceptance/invitations/4194316",
      undefined,
      OrgV3.BOUNDS.cancelOrgInvitation,
    ],
    [
      "GET",
      "/api/v3/repos/:owner/:repo/invitations",
      "/api/v3/repos/acceptance/pin/invitations",
      undefined,
      OrgV3.BOUNDS.repoInvitations,
    ],
    [
      "DELETE",
      "/api/v3/repos/:owner/:repo/invitations/:invitation_id",
      "/api/v3/repos/acceptance/pin/invitations/4194316",
      undefined,
      OrgV3.BOUNDS.cancelRepoInvitation,
    ],
    [
      "GET",
      "/api/v3/user/memberships/orgs",
      "/api/v3/user/memberships/orgs",
      undefined,
      OrgV3.BOUNDS.userMemberships,
    ],
    [
      "GET",
      "/api/v3/user/memberships/orgs/:org",
      "/api/v3/user/memberships/orgs/acceptance",
      undefined,
      OrgV3.BOUNDS.userMembership,
    ],
    [
      "PATCH",
      "/api/v3/user/memberships/orgs/:org",
      "/api/v3/user/memberships/orgs/acceptance",
      { state: "active" },
      OrgV3.BOUNDS.answerMembership,
    ],
    [
      "DELETE",
      "/api/v3/user/memberships/orgs/:org",
      "/api/v3/user/memberships/orgs/acceptance",
      undefined,
      OrgV3.BOUNDS.answerMembership,
    ],
    [
      "PATCH",
      "/api/v3/users/:agent/repository_invitations/:invitation_id",
      "/api/v3/users/mona%2Fscout/repository_invitations/4194316",
      undefined,
      OrgV3.BOUNDS.agentInvitation,
    ],
    [
      "DELETE",
      "/api/v3/users/:agent/repository_invitations/:invitation_id",
      "/api/v3/users/mona/scout/repository_invitations/4194316",
      undefined,
      OrgV3.BOUNDS.agentInvitation,
    ],
  ];

const ORG_V3_KEYS = new Set(ORG_V3.map(([m, route]) => m + " " + route));

/** GitHub's Projects REST (rest/projects-ops.ts): each route and a path for it. */
const PROJECTS: readonly (readonly [string, string, string, unknown])[] = [
  ...(
    [
      ["orgs", ":org", "acceptance"],
      ["users", ":username", "mona"],
    ] as const
  ).flatMap(([kind, who, login]) => {
    const route = "/api/v3/" + kind + "/" + who + "/projectsV2";
    const path = "/api/v3/" + kind + "/" + login + "/projectsV2";
    return [
      ["GET", route, path, undefined],
      ["GET", route + "/:project_number", path + "/1", undefined],
      ["GET", route + "/:project_number/fields", path + "/1/fields", undefined],
      [
        "POST",
        route + "/:project_number/fields",
        path + "/1/fields",
        { name: "Due", data_type: "date" },
      ],
      [
        "GET",
        route + "/:project_number/fields/:field_id",
        path + "/1/fields/3",
        undefined,
      ],
      ["GET", route + "/:project_number/items", path + "/1/items", undefined],
      [
        "POST",
        route + "/:project_number/items",
        path + "/1/items",
        { type: "Issue", owner: "acme", repo: "pin", number: 1 },
      ],
      [
        "GET",
        route + "/:project_number/items/:item_id",
        path + "/1/items/1",
        undefined,
      ],
      [
        "PATCH",
        route + "/:project_number/items/:item_id",
        path + "/1/items/1",
        { fields: [] },
      ],
      [
        "DELETE",
        route + "/:project_number/items/:item_id",
        path + "/1/items/1",
        undefined,
      ],
      ["POST", route + "/:project_number/restore", path + "/1/restore", {}],
    ] as const;
  }),
  [
    "POST",
    "/api/v3/orgs/:org/projectsV2/:project_number/drafts",
    "/api/v3/orgs/acceptance/projectsV2/1/drafts",
    { title: "T" },
  ],
  [
    "POST",
    "/api/v3/user/:user_id/projectsV2/:project_number/drafts",
    "/api/v3/user/1/projectsV2/1/drafts",
    { title: "T" },
  ],
  [
    "GET",
    "/api/v3/orgs/:org/projectsV2/:project_number/views/:view_number/items",
    "/api/v3/orgs/acceptance/projectsV2/1/views/1/items",
    undefined,
  ],
  [
    "GET",
    "/api/v3/users/:username/projectsV2/:project_number/views/:view_number/items",
    "/api/v3/users/acceptance/projectsV2/1/views/1/items",
    undefined,
  ],
  [
    "POST",
    "/api/v3/orgs/:org/projectsV2/:project_number/views",
    "/api/v3/orgs/acceptance/projectsV2/1/views",
    { name: "Board", layout: "board" },
  ],
  [
    "POST",
    "/api/v3/users/:user_id/projectsV2/:project_number/views",
    "/api/v3/users/1/projectsV2/1/views",
    { name: "Board", layout: "board" },
  ],
  [
    "GET",
    "/api/v3/orgs/:org/projectsV2/:project_number/views",
    "/api/v3/orgs/acceptance/projectsV2/1/views",
    undefined,
  ],
  [
    "GET",
    "/api/v3/orgs/:org/projectsV2/:project_number/views/:view_number",
    "/api/v3/orgs/acceptance/projectsV2/1/views/1",
    undefined,
  ],
  [
    "PATCH",
    "/api/v3/orgs/:org/projectsV2/:project_number/views/:view_number",
    "/api/v3/orgs/acceptance/projectsV2/1/views/1",
    { group_by: [], slice_by: null, after: null },
  ],
  [
    "DELETE",
    "/api/v3/orgs/:org/projectsV2/:project_number/views/:view_number",
    "/api/v3/orgs/acceptance/projectsV2/1/views/1",
    undefined,
  ],
  [
    "GET",
    "/api/v3/users/:user_id/projectsV2/:project_number/views",
    "/api/v3/users/1/projectsV2/1/views",
    undefined,
  ],
  [
    "GET",
    "/api/v3/users/:user_id/projectsV2/:project_number/views/:view_number",
    "/api/v3/users/1/projectsV2/1/views/1",
    undefined,
  ],
  [
    "PATCH",
    "/api/v3/users/:user_id/projectsV2/:project_number/views/:view_number",
    "/api/v3/users/1/projectsV2/1/views/1",
    { group_by: [], slice_by: null, after: null },
  ],
  [
    "DELETE",
    "/api/v3/users/:user_id/projectsV2/:project_number/views/:view_number",
    "/api/v3/users/1/projectsV2/1/views/1",
    undefined,
  ],
];

const projectsRoute = (path: string): boolean => path.includes("/projectsV2");

/** gh's Dev Tunnels calls for a codespace (tunnels-ops.ts): a token the Account turns down, within the bound. */
const TUNNEL =
  "/tunnels/" +
  CodespacesRest.codespaceName({
    id: 2 ** 40 + 5,
    owner: "mona",
    name: "helper",
  });
const TUNNEL_CASES: readonly Case[] = (
  [
    ["GET", "/tunnels/:tunnel_id", ""],
    ["GET", "/tunnels/:tunnel_id/ports", "/ports"],
    ["POST", "/tunnels/:tunnel_id/ports", "/ports"],
    ["GET", "/tunnels/:tunnel_id/ports/:port", "/ports/22"],
    ["PUT", "/tunnels/:tunnel_id/ports/:port", "/ports/22"],
    ["DELETE", "/tunnels/:tunnel_id/ports/:port", "/ports/22"],
  ] as const
).map(([method, route, suffix]) => ({
  method,
  route,
  name: "gh's tunnel call",
  exact: false,
  async run() {
    const w = fakeWorld();
    await call(w, method, TUNNEL + suffix, {
      auth: "Tunnel ght1.x.y",
      body:
        method === "GET" || method === "DELETE"
          ? undefined
          : { portNumber: 22 },
    });
    return w;
  },
}));

const CASES: readonly Case[] = [
  ...ORG_PEOPLE_CASES,
  ...TUNNEL_CASES,
  ...PROJECTS.map(([method, route, path, body]): Case => ({
    method,
    route,
    name: "a person's call",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, method, path, {
        auth: "Bearer " + w.accounts.person.token,
        body,
      });
      return w;
    },
  })),
  ...ORG_V3.map(([method, route, path, body]): Case => ({
    method,
    route,
    name: "a person's call",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, method, path, {
        auth: "Bearer " + w.accounts.person.token,
        body,
      });
      return w;
    },
  })),
  ...(
    [["/api/repos/:owner/:repo/export", "/api/repos/acme/pin/export"]] as const
  ).flatMap(([route, base]): Case[] =>
    (
      [
        ["POST", ""],
        ["GET", "/:id"],
        ["DELETE", "/:id"],
        ["GET", "/:id/tables/:table"],
        ["GET", "/:id/collaborators"],
        ["GET", "/:id/teams"],
        ["GET", "/:id/shut-out"],
        ["GET", "/:id/invitations"],
        ["GET", "/:id/makers"],
        ["GET", "/:id/objects"],
        ["GET", "/:id/object"],
      ] as const
    ).map(([method, suffix]): Case => ({
      method,
      route: route + suffix,
      name: "an admin's export call",
      exact: false,
      async run() {
        const w = fakeWorld();
        await call(
          w,
          method,
          base +
            suffix.replace(":id", EXPORT_ID).replace(":table", "refs") +
            (suffix.endsWith("/object")
              ? "?path=packs%2F%7Bkey%7D%2F1.pack"
              : ""),
          { auth: "Bearer " + w.accounts.person.token },
        );
        return w;
      },
    })),
  ),
  ...(
    [
      ["/api/repos/:owner/:repo/imports", "/api/repos/acceptance/pin/imports"],
    ] as const
  ).flatMap(([route, base]): Case[] =>
    (
      [
        ["POST", "", undefined, undefined],
        ["GET", `/${IMPORT_ID}/parts/:n`, `/${IMPORT_ID}/parts/1`, undefined],
        ["PUT", `/${IMPORT_ID}/parts/:n`, `/${IMPORT_ID}/parts/1`, "PACK"],
        ["POST", `/${IMPORT_ID}/complete`, `/${IMPORT_ID}/complete`, "{}"],
      ] as const
    ).map(([method, suffix, path, raw]): Case => ({
      method,
      route: route + suffix.replace(IMPORT_ID, ":id"),
      name: "a person's import call",
      exact: false,
      async run() {
        const w = fakeWorld();
        await call(w, method, base + (path ?? ""), {
          auth: "Bearer " + w.accounts.person.token,
          ...(raw === undefined
            ? {}
            : { raw, headers: { "content-length": String(raw.length) } }),
        });
        return w;
      },
    })),
  ),
  ...(
    [
      ["GET", "", undefined],
      ["PUT", "", { value: "made-up", where: { hosts: ["api.example.com"] } }],
      ["DELETE", "", undefined],
      ["PUT", "/agents/deployer", { until: null }],
      ["DELETE", "/agents/deployer", undefined],
      ["GET", "/uses", undefined],
      ["PUT", "/workflows", { until: null }],
      ["DELETE", "/workflows", undefined],
      ["PUT", "/mirror", {}],
      ["DELETE", "/mirror", undefined],
    ] as const
  ).map(([method, below, body]): Case => ({
    method,
    route:
      "/api/repos/:owner/:repo/keys/:name" +
      (below === "" ||
      below === "/uses" ||
      below === "/workflows" ||
      below === "/mirror"
        ? below
        : "/agents/:login"),
    name: "a signed-in caller's key, by name: " + method + below,
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(
        w,
        method,
        "/api/repos/acceptance/pin/keys/SITE_TOKEN" + below,
        {
          auth: "Bearer " + w.accounts.person.token,
          ...(body === undefined ? {} : { body }),
        },
      );
      return w;
    },
  })),
  // An account's keys for its agents, by name, each with the names its answer is given.
  ...(
    [
      ["GET", "", ""],
      ["POST", "", ""],
      ["GET", "/:name", "/SITE"],
      ["PUT", "/:name", "/SITE"],
      ["DELETE", "/:name", "/SITE"],
      ["GET", "/:name/uses", "/SITE/uses"],
      ["PUT", "/:name/agents/:agent", "/SITE/agents/mona%2Fscout"],
      ["DELETE", "/:name/agents/:agent", "/SITE/agents/mona%2Fscout"],
      ["PUT", "/:name/repositories/:repo", "/SITE/repositories/pin"],
      ["DELETE", "/:name/repositories/:repo", "/SITE/repositories/pin"],
      ["GET", "/asks", "/asks"],
      ["GET", "/asks/:id", "/asks/4"],
      ["PUT", "/asks/:id", "/asks/4"],
      ["DELETE", "/asks/:id", "/asks/4"],
    ] as const
  ).map(([method, below, path]): Case => ({
    method,
    route: "/api/accounts/:login/keys" + below,
    name: "an account's key, by name: " + method + below,
    exact: false,
    async run() {
      const key = {
        users: [{ agentId: 2 ** 40 + 1025, givenBy: 101, fromId: null }],
        repositories: [{ repoId: 501 }],
        uses: [{ by: { kind: "agent", id: 2 ** 40 + 1025 }, in: [501] }],
      };
      const w = fakeWorld({
        tenant: (s) =>
          s.path.startsWith("/account-keys")
            ? s.method === "DELETE"
              ? { status: 204, body: null }
              : { status: 200, body: { ...key, keys: [key], key } }
            : undefined,
      });
      const r = await call(w, method, "/api/accounts/acceptance/keys" + path, {
        auth: "Bearer " + w.accounts.person.token,
        ...(method === "POST"
          ? { body: { agents: ["mona/scout"], repositories: ["pin"] } }
          : method === "PUT"
            ? { body: {} }
            : {}),
      });
      expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
      return w;
    },
  })),
  {
    method: "POST",
    route: "/api/keys/asks",
    name: "a key an agent asks whoever it belongs to for",
    exact: false,
    async run() {
      const w = fakeWorld({ tenant: () => ({ status: 201, body: {} }) });
      const r = await call(w, "POST", "/api/keys/asks", {
        auth: "Bearer " + w.accounts.agent.token,
        body: { name: "SITE", repository: "acceptance/pin" },
      });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      return w;
    },
  },
  ...(["PUT", "DELETE"] as const).map((method): Case => ({
    method,
    route: "/api/keys/:name/agents/:agent",
    name: "a key an agent passes on: " + method,
    exact: false,
    async run() {
      const w = fakeWorld({ tenant: () => ({ status: 204, body: null }) });
      const r = await call(w, method, "/api/keys/SITE/agents/mona%2Fscout", {
        auth: "Bearer " + w.accounts.agent.token,
        ...(method === "PUT" ? { body: {} } : {}),
      });
      expect(r.status, JSON.stringify(r.body)).toBe(204);
      return w;
    },
  })),
  ...(
    [
      ["GET", undefined],
      ["POST", { repository: "mona/hello", token: "github_pat_example" }],
      ["DELETE", undefined],
    ] as const
  ).map(([method, body]): Case => ({
    method,
    route: "/api/repos/:owner/:repo/github-import",
    name: "a copy of a GitHub repository's issues: " + method,
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, method, "/api/repos/acceptance/pin/github-import", {
        auth: "Bearer " + w.accounts.person.token,
        ...(body === undefined ? {} : { body }),
      });
      return w;
    },
  })),
  ...(
    [
      ["GET", "", undefined],
      ["PUT", "", { remote: "github.com/c9r/pin", key: "SITE_TOKEN" }],
      ["DELETE", "", undefined],
      ["POST", "/push", undefined],
    ] as const
  ).map(([method, below, body]): Case => ({
    method,
    route: "/api/repos/:owner/:repo/mirror" + below,
    name: "a repository's mirror: " + method + below,
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, method, "/api/repos/acceptance/pin/mirror" + below, {
        auth: "Bearer " + w.accounts.person.token,
        ...(body === undefined ? {} : { body }),
      });
      return w;
    },
  })),
  ...(
    [
      [
        "POST",
        "",
        { name: "SITE_TOKEN", where: { hosts: ["api.example.com"] }, why: "" },
      ],
      ["GET", "", undefined],
      ["GET", "/1", undefined],
      ["PUT", "/1", { value: "made-up" }],
      ["DELETE", "/1", undefined],
    ] as const
  ).map(([method, below, body]): Case => ({
    method,
    route: "/api/repos/:owner/:repo/keys/asks" + (below === "" ? "" : "/:id"),
    name: "an ask for a key: " + method + below,
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, method, "/api/repos/acceptance/pin/keys/asks" + below, {
        auth: "Bearer " + w.accounts.person.token,
        ...(body === undefined ? {} : { body }),
      });
      return w;
    },
  })),
  {
    method: "GET",
    route: "/api/v3/orgs/:org/teams/:team_slug/repos/:owner/:repo",
    name: "a team's grant on an org repository, by slug",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(
        w,
        "GET",
        "/api/v3/orgs/acceptance/teams/core/repos/acceptance/pin",
        {
          auth: "Bearer " + w.accounts.person.token,
        },
      );
      return w;
    },
  },
  {
    method: "PUT",
    route: "/api/v3/orgs/:org/teams/:team_slug/repos/:owner/:repo",
    name: "a team's grant on an org repository, by slug",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(
        w,
        "PUT",
        "/api/v3/orgs/acceptance/teams/core/repos/acceptance/pin",
        {
          auth: "Bearer " + w.accounts.person.token,
          body: { permission: "maintain" },
        },
      );
      return w;
    },
  },
  {
    method: "DELETE",
    route: "/api/v3/orgs/:org/teams/:team_slug/repos/:owner/:repo",
    name: "a team's grant on an org repository, by slug",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(
        w,
        "DELETE",
        "/api/v3/orgs/acceptance/teams/core/repos/acceptance/pin",
        {
          auth: "Bearer " + w.accounts.person.token,
        },
      );
      return w;
    },
  },
  {
    method: "GET",
    route: "/api/v3/repos/:owner/:repo/teams",
    name: "an org repository's teams, a page from its Tenant",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "GET", "/api/v3/repos/acceptance/pin/teams", {
        auth: "Bearer " + w.accounts.person.token,
      });
      return w;
    },
  },
  {
    method: "POST",
    route: "/acceptance/agents",
    name: "a new agent",
    exact: true,
    async run() {
      const w = fakeWorld();
      await call(w, "POST", "/acceptance/agents", {
        auth: ADMIN_AUTH,
        body: { name: "acc-bound" },
      });
      return w;
    },
  },
  {
    method: "POST",
    route: "/acceptance/repos",
    name: "a repository with writers and readers, its grants tried twice",
    exact: true,
    async run() {
      const w = fakeWorld({ grantFailures: 1 });
      await call(w, "POST", "/acceptance/repos", {
        auth: ADMIN_AUTH,
        body: { name: "acc-bound", writers: ["w"], readers: ["r"] },
      });
      return w;
    },
  },
  {
    method: "GET",
    route: "/acceptance/repos/:name/log",
    name: "a long log, streamed through",
    exact: true,
    async run() {
      const w = fakeWorld({
        log: Array.from({ length: 6000 }, (_, i) =>
          update(i + 1, i % 2 === 0 ? "w" : "r"),
        ),
      });
      await call(w, "GET", "/acceptance/repos/pin/log", { auth: ADMIN_AUTH });
      return w;
    },
  },
  ...(
    [
      "/api/admin/repos",
      "/api/admin/agents",
      "/api/admin/export/accounts",
    ] as const
  ).map((route) => ({
    method: "GET",
    route,
    name: "a site administrator not yet verified",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "GET", route, {
        auth: "Bearer " + w.accounts.admin.token,
      });
      return w;
    },
  })),
  {
    method: "POST",
    route: "/api/admin/repos",
    name: "a site administrator not yet verified makes a repository to restore into",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "POST", "/api/admin/repos", {
        auth: "Bearer " + w.accounts.admin.token,
        body: { owner: "mona", name: "notes" },
      });
      return w;
    },
  },
  {
    method: "GET",
    route: "/api/admin/instance",
    name: "a site administrator not yet verified reads the instance's line",
    exact: false,
    async run() {
      const w = fakeWorld({
        engine: () => ({
          status: 200,
          body: {
            version: null,
            deployed_at: null,
            deploy: null,
          },
        }),
      });
      await call(w, "GET", "/api/admin/instance", {
        auth: "Bearer " + w.accounts.admin.token,
      });
      return w;
    },
  },
  {
    method: "POST",
    route: "/api/admin/pitr",
    name: "a site administrator not yet verified recovers a repository",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "POST", "/api/admin/pitr", {
        auth: "Bearer " + w.accounts.admin.token,
        body: { object: "repo", name: "acceptance/pin", bookmark: "b" },
      });
      return w;
    },
  },
  {
    method: "PUT",
    route: "/api/admin/repos/:repo/grants/:login",
    name: "a site administrator not yet verified restores an agent's grant",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(
        w,
        "PUT",
        "/api/admin/repos/acceptance%2Fpin/grants/acceptance-agents%2Fw",
        { auth: "Bearer " + w.accounts.admin.token, body: { role: "write" } },
      );
      return w;
    },
  },
  {
    method: "POST",
    route: "/api/admin/repos/:repo/kept/expire",
    name: "a site administrator not yet verified",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "POST", "/api/admin/repos/pin/kept/expire", {
        auth: "Bearer " + w.accounts.admin.token,
      });
      return w;
    },
  },
  {
    method: "POST",
    route: "/api/admin/projects/:project_id/retell",
    name: "a site administrator not yet verified",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "POST", "/api/admin/projects/9001/retell", {
        auth: "Bearer " + w.accounts.admin.token,
      });
      return w;
    },
  },
  {
    method: "GET",
    route: "/api/admin/projects/:project_id/retell",
    name: "a site administrator not yet verified",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "GET", "/api/admin/projects/9001/retell", {
        auth: "Bearer " + w.accounts.admin.token,
      });
      return w;
    },
  },
  {
    method: "POST",
    route: "/api/admin/repos/:repo/retell",
    name: "a site administrator not yet verified",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "POST", "/api/admin/repos/pin/retell", {
        auth: "Bearer " + w.accounts.admin.token,
      });
      return w;
    },
  },
  {
    method: "GET",
    route: "/api/admin/repos/:repo/retell",
    name: "a site administrator not yet verified",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "GET", "/api/admin/repos/pin/retell", {
        auth: "Bearer " + w.accounts.admin.token,
      });
      return w;
    },
  },
  {
    method: "GET",
    route: "/api/admin/repos/:repo/reclaim",
    name: "a site administrator not yet verified",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "GET", "/api/admin/repos/pin/reclaim", {
        auth: "Bearer " + w.accounts.admin.token,
      });
      return w;
    },
  },
  {
    method: "POST",
    route: "/api/admin/repos/:repo/reclaim",
    name: "a site administrator not yet verified makes reclaim's scan due",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "POST", "/api/admin/repos/pin/reclaim", {
        auth: "Bearer " + w.accounts.admin.token,
      });
      return w;
    },
  },
  {
    method: "GET",
    route: "/api/admin/repos/:repo/check",
    name: "a site administrator starting a check",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "GET", "/api/admin/repos/pin/check", {
        auth: "Bearer " + w.accounts.admin.token,
      });
      return w;
    },
  },
  {
    method: "POST",
    route: "/api/v3/agents/:owner/:name/repositories",
    name: "an owner names one owner's repositories for an agent that's made",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "POST", "/api/v3/agents/acceptance/w/repositories", {
        auth: "Bearer " + w.accounts.person.token,
        body: { repositories: ["acceptance/pin"] },
      });
      return w;
    },
  },
  ...(["GET", "DELETE"] as const).map((method) => ({
    method,
    route: "/api/v3/agents/:owner/:name/repositories/all",
    name: "an owner asks for, or takes away, an agent's role on every repository",
    exact: false,
    async run() {
      const w = fakeWorld({ tenant: () => ({ status: 200, body: null }) });
      await call(w, method, "/api/v3/agents/acceptance/w/repositories/all", {
        auth: "Bearer " + w.accounts.person.token,
      });
      return w;
    },
  })),
  {
    method: "PUT",
    route: "/api/v3/agents/:owner/:name/may_start",
    name: "an owner turns an agent's switch off",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "PUT", "/api/v3/agents/acceptance/w/may_start", {
        auth: "Bearer " + w.accounts.person.token,
        body: { may_start: false },
      });
      return w;
    },
  },
  {
    method: "PUT",
    route: "/api/admin/accounts/:name",
    name: "a site administrator's person, an administrator",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "PUT", "/api/admin/accounts/octocat", {
        auth: "Bearer " + w.accounts.admin.token,
        body: { admin: true },
      });
      return w;
    },
  },
  {
    method: "POST",
    route: "/api/admin/accounts/:name/revoke",
    name: "a site administrator not yet verified",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "POST", "/api/admin/accounts/mona/revoke", {
        auth: "Bearer " + w.accounts.admin.token,
      });
      return w;
    },
  },
  {
    method: "POST",
    route: "/api/admin/signin/links",
    name: "a caller not yet verified",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "POST", "/api/admin/signin/links", {
        auth: "Bearer " + w.accounts.admin.token,
        body: { login: "hubot" },
      });
      return w;
    },
  },
  {
    method: "DELETE",
    route: "/api/admin/signin/links/:login",
    name: "a caller not yet verified",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "DELETE", "/api/admin/signin/links/hubot", {
        auth: "Bearer " + w.accounts.admin.token,
      });
      return w;
    },
  },
  {
    method: "GET",
    route: "/api/admin/signin",
    name: "a caller not yet verified",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "GET", "/api/admin/signin", {
        auth: "Bearer " + w.accounts.admin.token,
      });
      return w;
    },
  },
  {
    method: "PUT",
    route: "/api/admin/signin",
    name: "a caller not yet verified",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "PUT", "/api/admin/signin", {
        auth: "Bearer " + w.accounts.admin.token,
        body: { join: "open", domains: [], verifiedEmail: true },
      });
      return w;
    },
  },
  {
    method: "POST",
    route: "/api/admin/signin/invites",
    name: "a caller not yet verified",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "POST", "/api/admin/signin/invites", {
        auth: "Bearer " + w.accounts.admin.token,
        body: {
          email: "used@example.com",
          invitedBy: "mona",
          createdAt: 1,
          usedBy: "mona",
          usedAt: 2,
        },
      });
      return w;
    },
  },
  {
    method: "GET",
    route: "/api/me",
    name: "an agent",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "GET", "/api/me", {
        auth: "Bearer " + w.accounts.agent.token,
      });
      return w;
    },
  },
  {
    method: "GET",
    route: "/api/instance",
    name: "a stranger",
    exact: true,
    async run() {
      const w = fakeWorld();
      await call(w, "GET", "/api/instance");
      return w;
    },
  },
  {
    method: "PUT",
    route: "/api/admin/instance",
    name: "a caller not yet verified",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "PUT", "/api/admin/instance", {
        auth: "Bearer " + w.accounts.admin.token,
        body: { name: "Acme" },
      });
      return w;
    },
  },
  {
    method: "GET",
    route: "/api/admin/accounts/:name",
    name: "an agent, with its tree, caps, names and repositories",
    // The caller's worst (a cached seal that no longer opens) isn't this cold one.
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "GET", "/api/admin/accounts/mona%2Fscout", {
        auth: "Bearer " + w.accounts.admin.token,
      });
      return w;
    },
  },
  ...(["GET", "POST"] as const).map((method) => ({
    method,
    route: "/api/admin/accounts/:name/retell",
    name: "a site administrator not yet verified",
    exact: false,
    async run() {
      const w = fakeWorld({ account: agentAccount });
      const res = await call(
        w,
        method,
        "/api/admin/accounts/acceptance-agents%2Fw/retell",
        { auth: "Bearer " + w.accounts.admin.token },
      );
      expect(res.status).toBeLessThan(300);
      return w;
    },
  })),
  {
    method: "GET",
    route: "/api/admin/accounts/:login/refused",
    name: "a site administrator",
    exact: false,
    async run() {
      const w = fakeWorld();
      const res = await call(w, "GET", "/api/admin/accounts/mona/refused", {
        auth: "Bearer " + w.accounts.admin.token,
      });
      expect(res.status).toBe(200);
      return w;
    },
  },
  {
    method: "POST",
    route: "/api/admin/accounts/:login/refused/replay",
    name: "a site administrator",
    exact: false,
    async run() {
      const w = fakeWorld();
      const res = await call(
        w,
        "POST",
        "/api/admin/accounts/mona/refused/replay",
        {
          auth: "Bearer " + w.accounts.admin.token,
          body: { stream: { kind: "account", id: 9 }, seq: 3 },
        },
      );
      expect(res.status).toBe(200);
      return w;
    },
  },
  {
    method: "GET",
    route: "/api/admin/accounts/:login/caps",
    name: "a site administrator",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "GET", "/api/admin/accounts/mona/caps", {
        auth: "Bearer " + w.accounts.admin.token,
      });
      return w;
    },
  },
  {
    method: "PUT",
    route: "/api/admin/accounts/:login/caps",
    name: "a site administrator",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "PUT", "/api/admin/accounts/mona/caps", {
        auth: "Bearer " + w.accounts.admin.token,
        body: { agents: 2_000, reason: "runs a program" },
      });
      return w;
    },
  },
  {
    method: "GET",
    route: "/api/admin/accounts/:login/plan",
    name: "a site administrator",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "GET", "/api/admin/accounts/mona/plan", {
        auth: "Bearer " + w.accounts.admin.token,
      });
      return w;
    },
  },
  {
    method: "GET",
    route: "/api/admin/accounts/:login/places",
    name: "a site administrator",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "GET", "/api/admin/accounts/mona/places", {
        auth: "Bearer " + w.accounts.admin.token,
      });
      return w;
    },
  },
  {
    method: "PUT",
    route: "/api/admin/accounts/:login/places",
    name: "a site administrator",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "PUT", "/api/admin/accounts/mona/places", {
        auth: "Bearer " + w.accounts.admin.token,
        body: { jobs: 100, sessions: 100 },
      });
      return w;
    },
  },
  {
    method: "GET",
    route: "/api/admin/accounts/:login/machines",
    name: "a site administrator",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "GET", "/api/admin/accounts/mona/machines", {
        auth: "Bearer " + w.accounts.admin.token,
      });
      return w;
    },
  },
  {
    method: "PUT",
    route: "/api/admin/accounts/:login/machines",
    name: "a site administrator",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "PUT", "/api/admin/accounts/mona/machines", {
        auth: "Bearer " + w.accounts.admin.token,
        body: { limit_usd: 50 },
      });
      return w;
    },
  },
  {
    method: "PUT",
    route: "/api/admin/accounts/:login/plan",
    name: "a site administrator",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "PUT", "/api/admin/accounts/mona/plan", {
        auth: "Bearer " + w.accounts.admin.token,
        body: { plan: "pro", reason: "restored" },
      });
      return w;
    },
  },
  {
    method: "PATCH",
    route: "/api/admin/users/:login/rate_limit",
    name: "a site administrator",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "PATCH", "/api/admin/users/mona/rate_limit", {
        auth: "Bearer " + w.accounts.admin.token,
        body: { rate_limit: { core: 100 } },
      });
      return w;
    },
  },
  {
    method: "GET",
    route: "/api/admin/users/:login/notification-stats",
    name: "a site administrator",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "GET", "/api/admin/users/mona/notification-stats?hours=2", {
        auth: "Bearer " + w.accounts.admin.token,
      });
      return w;
    },
  },
  // REST v3: each read with a person's credential on a cold seal cache (the caller's worst). The
  // fakes answer what api's own steps reach; rest's own calls are bounded by its BOUNDS (below).
  {
    method: "POST",
    route: "/api/v3/repos/:owner/:repo/pulls",
    name: "a person opens a pull request",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "POST", "/api/v3/repos/acceptance/pin/pulls", {
        auth: "Bearer " + w.accounts.person.token,
        body: { title: "t", head: "feature", base: "main" },
      });
      return w;
    },
  },
  {
    method: "GET",
    route: "/api/v3/users/:agent/reach",
    name: "its person's read, the goal's title fetched (the worst case)",
    exact: false,
    async run() {
      const w = fakeWorld({
        reach: {
          session: {
            state: "running",
            goal: { repo: "acceptance/pin", number: 7 },
            machine: false,
          },
          exhausted: false,
          roles: { 101: "admin", [SCOUT_ID]: "write" },
        },
      });
      await call(
        w,
        "GET",
        "/api/v3/users/mona%2Fscout/reach?repo=acceptance/pin",
        {
          auth: "Bearer " + w.accounts.admin.token,
        },
      );
      return w;
    },
  },
  {
    method: "GET",
    route: "/api/v3/users/:username/received_events",
    name: "what others did, as gh status asks it, and never another's",
    exact: false,
    async run() {
      const event = (seq: number, actorId: number, kind: string) => ({
        tenantId: 1,
        seq,
        at: Date.now(),
        repoId: 501,
        actorId,
        kind,
        payload: { action: "opened", number: 5 },
        subject: { kind: "issue", id: "5" },
        title: "It breaks",
      });
      const w = fakeWorld({
        service: (s) =>
          s.path.startsWith("/reads/events?")
            ? {
                status: 200,
                body: {
                  events: [
                    event(9, 1, "issues.opened"),
                    event(8, 101, "issues.opened"),
                  ],
                  cursor: null,
                },
              }
            : undefined,
      });
      const auth = "Bearer " + w.accounts.admin.token;

      const ask = (who: string) =>
        call(w, "GET", "/api/v3/users/" + who + "/received_events", { auth });
      expect((await ask("somebody-else")).status).toBe(404);
      w.sent.length = 0;
      const r = await ask("mona");
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      // Their own isn't received.
      expect(r.body).toMatchObject([
        {
          id: "1:9",
          type: "IssuesEvent",
          // What gh status --org keeps by.
          org: { id: 1, login: "acceptance" },
          repo: { name: "acceptance/pin" },
          payload: {
            action: "opened",
            issue: { number: 5, title: "It breaks" },
          },
        },
      ]);
      expect(r.body).toHaveLength(1);
      return w;
    },
  },
  ...(["", "/public"] as const).map((kind) => ({
    method: "GET",
    route: "/api/v3/users/:username/events" + kind,
    name: "what one person or agent did, in the repositories the caller reads",
    exact: false,
    async run() {
      const w = fakeWorld({
        service: (s) =>
          s.path.startsWith("/reads/events?")
            ? {
                status: 200,
                body: {
                  events: [
                    {
                      tenantId: 1,
                      seq: 9,
                      at: Date.now(),
                      repoId: 501,
                      actorId: 101,
                      kind: "issues.opened",
                      payload: { action: "opened", number: 5 },
                      subject: { kind: "issue", id: "5" },
                      title: "It breaks",
                    },
                  ],
                  cursor: null,
                },
              }
            : undefined,
      });
      const ask = (who: string, auth?: string) =>
        call(
          w,
          "GET",
          "/api/v3/users/" + who + "/events" + kind,
          auth === undefined ? {} : { auth },
        );
      const auth = "Bearer " + w.accounts.admin.token;
      expect((await ask("nobody-at-all", auth)).status).toBe(404);
      expect((await ask("mona")).status).toBe(401);
      for (const agent of ["mona/scout", "mona%2Fscout"])
        expect((await ask(agent, auth)).status, agent).toBe(200);
      w.sent.length = 0;
      const r = await ask("mona", auth);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      // The reads are asked for this one's alone.
      expect(
        w.sent.find((s) => s.path.startsWith("/reads/events?"))?.path,
      ).toContain("actorId=101");
      expect(r.body).toMatchObject([
        {
          id: "1:9",
          type: "IssuesEvent",
          actor: { login: "mona" },
          repo: { name: "acceptance/pin" },
          public: true,
        },
      ]);
      return w;
    },
  })),
  {
    method: "GET",
    route: "/api/v3/user/:account_id",
    name: "a person, an organization and an agent by id, as by name",
    exact: false,
    async run() {
      const w = fakeWorld();
      const auth = "Bearer " + w.accounts.admin.token;
      for (const login of ["mona", "acceptance", "mona%2Fscout"]) {
        const named = await call(w, "GET", "/api/v3/users/" + login, { auth });
        const { id } = named.body as { id: number };
        const r = await call(w, "GET", "/api/v3/user/" + String(id), { auth });
        expect(r.status, login).toBe(200);
        expect(r.body, login).toEqual(named.body);
      }
      for (const none of ["999999999", "0", "12x"])
        expect(
          (await call(w, "GET", "/api/v3/user/" + none, { auth })).status,
          none,
        ).toBe(404);
      w.sent.length = 0;
      await call(w, "GET", "/api/v3/user/101", { auth });
      return w;
    },
  },
  {
    method: "GET",
    route: "/api/events",
    name: "one actor's events in one repository, from a cursor",
    exact: false,
    async run() {
      const w = fakeWorld({
        service: (s) =>
          s.path.startsWith("/reads/events?")
            ? {
                status: 200,
                body: {
                  events: [
                    {
                      tenantId: 1,
                      seq: 9,
                      at: 1,
                      repoId: 501,
                      actorId: 101,
                      kind: "pulls.thread_resolved",
                      payload: { pull: 5 },
                      subject: { kind: "review-comment", id: "7" },
                      title: null,
                    },
                  ],
                  cursor: null,
                  tail: "c1.next",
                },
              }
            : undefined,
      });
      const r = await call(
        w,
        "GET",
        "/api/events?repo=acceptance/pin&actor=mona&after=c1.here&wait=5",
        { auth: "Bearer " + w.accounts.person.token },
      );
      expect(r.status).toBe(200);
      return w;
    },
  },
  ...NOTIFICATION_CALLS.map(([method, route, path, body]) => ({
    method,
    route,
    name: "the caller's own Inbox",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, method, path, {
        auth: "Bearer " + w.accounts.person.token,
        ...(body === undefined ? {} : { body }),
      });
      return w;
    },
  })),
  {
    method: "POST",
    route:
      "/api/v3/repos/:owner/:repo/secret-scanning/push-protection-bypasses",
    name: "push protection's bypass, the Repo's to decide for the pusher",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(
        w,
        "POST",
        PIN_ + "/secret-scanning/push-protection-bypasses",
        {
          auth: "Bearer " + w.accounts.person.token,
          body: { reason: "used_in_tests", placeholder_id: "p".repeat(27) },
        },
      );
      // Answered by the Repo, not by the API's own 404 for a path nothing takes.
      expect(w.sent.map((x) => x.path)).toContain(
        "/secret-scanning/push-protection-bypasses",
      );
      return w;
    },
  },
  {
    method: "GET",
    route: "/api/v3/repos/:owner/:repo/overlaps",
    name: "who else is changing these files, the Repo's overlap index",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "GET", PIN_ + "/overlaps?ref=fix", {
        auth: "Bearer " + w.accounts.person.token,
      });
      return w;
    },
  },
  ...(
    [
      ["GET", ""],
      ["GET", "/docs"],
      ["PUT", "/docs"],
      ["DELETE", "/docs"],
    ] as const
  ).map(([method, id]) => ({
    method,
    route: "/api/v3/repos/:owner/:repo/watches" + (id === "" ? "" : "/:id"),
    name: "the caller's watches in a repository: " + method + " watches" + id,
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, method, PIN_ + "/watches" + id, {
        auth: "Bearer " + w.accounts.person.token,
        ...(method === "PUT" ? { body: { paths: ["docs/**"] } } : {}),
      });
      return w;
    },
  })),
  ...(["GET", "PUT", "DELETE"] as const).map((method) => ({
    method,
    route: "/api/v3/repos/:owner/:repo/subscription",
    name: "the caller's watching or mute of a repository",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, method, PIN_ + "/subscription", {
        auth: "Bearer " + w.accounts.person.token,
        ...(method === "PUT" ? { body: { ignored: true } } : {}),
      });
      return w;
    },
  })),
  {
    method: "GET",
    route: "/api/v3/repos/:owner/:repo/subscribers",
    name: "who watches a repository, named by the directory",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "GET", PIN_ + "/subscribers", {
        auth: "Bearer " + w.accounts.person.token,
      });
      return w;
    },
  },
  ...(
    [
      "/api/v3/repos/:owner/:repo/collaborators/:username",
      "/api/v3/repos/:owner/:repo/collaborators/:username/permission",
    ] as const
  ).map((route) => ({
    method: "GET",
    route,
    name: "an agent's role, its chain from its Account (the worst case)",
    exact: false,
    async run() {
      const w = fakeWorld({
        reach: {
          session: null,
          exhausted: false,
          roles: { 101: "admin", [SCOUT_ID]: "write" },
        },
      });
      await call(
        w,
        "GET",
        "/api/v3/repos/acceptance/pin/collaborators/mona%2Fscout" +
          (route.endsWith("/permission") ? "/permission" : ""),
        { auth: "Bearer " + w.accounts.admin.token },
      );
      return w;
    },
  })),
  ...(
    [
      ["POST", "", "", '{"status":"in_progress"}'],
      ["POST", "/log", "/log", "log\n"],
      ["POST", "/log/parts/:seq", "/log/parts/0", "log\n"],
      ["PUT", "/summary", "/summary", "# done\n"],
      ["POST", "/artifacts", "/artifacts", "{}"],
      [
        "PUT",
        "/artifacts/:artifactId/parts/:n",
        "/artifacts/12/parts/1",
        "PK\u0003\u0004",
      ],
      [
        "POST",
        "/artifacts/:artifactId/complete",
        "/artifacts/12/complete",
        "{}",
      ],
      ["POST", "/artifacts/:artifactId/abort", "/artifacts/12/abort", "{}"],
      ["GET", "/runs/:runId/artifacts", "/runs/8/artifacts", ""],
      ["GET", "/artifacts/:artifactId/zip", "/artifacts/12/zip", ""],
      ["POST", "/caches/lookup", "/caches/lookup", '{"key":"k"}'],
      ["POST", "/caches", "/caches", '{"key":"k"}'],
      ["GET", "/caches/:cacheId", "/caches/3", ""],
      ["PUT", "/caches/:cacheId/parts/:n", "/caches/3/parts/1", "data"],
      ["POST", "/caches/:cacheId/complete", "/caches/3/complete", "{}"],
      ["POST", "/caches/:cacheId/abort", "/caches/3/abort", "{}"],
    ] as const
  ).map(([method, route, path, raw]): Case => ({
    method,
    route: "/api/runner/ci/jobs/:repoId/:jobId" + route,
    name: "a running job's own call, on its report claims",
    exact: true,
    async run() {
      const w = fakeWorld();
      const r = await call(w, method, "/api/runner/ci/jobs/501/7" + path, {
        auth: "Bearer " + (await reportSeal(501, 7)),
        headers:
          method === "GET"
            ? {}
            : {
                "content-length": String(raw.length),
                "x-githost-upload-id": "u-12",
              },
        ...(method === "GET" ? {} : { raw }),
      });
      expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
      return w;
    },
  })),
  {
    method: "POST",
    route: "/api/runner/github-fetch",
    name: "the engine's question before a call to GitHub",
    exact: true,
    async run() {
      const w = fakeWorld({
        repo: (s) =>
          s.path === "/github-import/door"
            ? { status: 200, body: { may: false } }
            : undefined,
      });
      const r = await call(w, "POST", "/api/runner/github-fetch", {
        auth: "Bearer " + (await githubFetchSeal()),
        body: { repoId: 501, jobId: "j-1" },
      });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return w;
    },
  },
  {
    method: "POST",
    route: "/api/runner/keys/use",
    name: "the engine's question about a saved key",
    exact: true,
    async run() {
      const w = fakeWorld({
        account: (s) =>
          s.path === "/stop/standing"
            ? { status: 200, body: { may: true, homeId: 9 } }
            : undefined,
        keys: () => ({
          status: 200,
          body: { answers: [{ may: false, message: "no" }] },
        }),
      });
      const r = await call(w, "POST", "/api/runner/keys/use", {
        auth: "Bearer " + (await keyUseSeal(2 ** 40 + 5)),
        body: { uses: [{ key: "r501.1" }] },
      });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return w;
    },
  },
  ...(
    [
      ["GET", ""],
      ["GET", "/:runner_id"],
      ["PATCH", "/:runner_id"],
      ["DELETE", "/:runner_id"],
      ["GET", "/:runner_id/allowed"],
      ["PUT", "/:runner_id/allowed/:login"],
      ["DELETE", "/:runner_id/allowed/:login"],
    ] as const
  ).flatMap(([method, suffix]) =>
    (
      [
        ["/api/v3/user/runners", "/api/v3/user/runners"],
        ["/api/v3/orgs/:org/runners", "/api/v3/orgs/acceptance/runners"],
      ] as const
    ).map(([base, path]): Case => ({
      method,
      route: base + suffix,
      name: "a person's runner registration call",
      exact: false,
      async run() {
        const w = fakeWorld();
        await call(
          w,
          method,
          path +
            (suffix === ""
              ? ""
              : "/0123456789abcdef" +
                suffix
                  .replace("/:runner_id", "")
                  .replace(":login", "mona/scout")),
          {
            auth: "Bearer " + w.accounts.person.token,
            ...(method === "PATCH" ? { body: { name: "studio" } } : {}),
          },
        );
        return w;
      },
    })),
  ),
  // The repositories a computer takes workflow jobs for (runners-ops.ts workflowsRoute), each down its
  // longest path: an offer that's written, and a withdrawal by a name the computer's list doesn't have.
  ...(
    [
      ["GET", ""],
      ["PUT", "/:owner/:repo"],
      ["DELETE", "/:owner/:repo"],
    ] as const
  ).flatMap(([method, suffix]) =>
    (
      [
        ["/api/v3/user/runners", "/api/v3/user/runners"],
        ["/api/v3/orgs/:org/runners", "/api/v3/orgs/acceptance/runners"],
      ] as const
    ).map(([base, path]): Case => ({
      method,
      route: base + "/:runner_id/workflows" + suffix,
      name: "a computer's workflow repositories",
      exact: true,
      spare: REQUEST_RETRIES,
      async run() {
        const offered = {
          repoId: 700,
          fullName: "mona/old-name",
          offeredBy: 101,
          offeredAt: 1,
        };
        const w = fakeWorld({
          repos: [{ id: 700, owner_id: 101, name: "diary" }],
          account: (s) =>
            s.path === "/runners/0123456789abcdef/allowed"
              ? { status: 200, body: { createdBy: 102, allowed: [] } }
              : undefined,
          runnerQueue: (s) =>
            s.path === "/workflows"
              ? {
                  status: 200,
                  body: {
                    name: "studio",
                    os: "macos",
                    arch: "arm64",
                    refused: null,
                    repos: [offered],
                  },
                }
              : s.path === "/workflows/repos/700"
                ? s.method === "PUT"
                  ? { status: 200, body: offered }
                  : { status: 204, body: null }
                : undefined,
          repo: (s) =>
            s.path === "/ci/computers/0123456789abcdef"
              ? { status: 200, body: {} }
              : undefined,
        });
        const r = await call(
          w,
          method,
          path +
            "/0123456789abcdef/workflows" +
            suffix.replace(":owner/:repo", "mona/diary"),
          { auth: "Bearer " + w.accounts.person.token },
        );
        expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
        return w;
      },
    })),
  ),
  // Adding a computer with a code, on a person's own token (runners-ops.ts joinsRoute).
  ...(
    [
      ["POST", "", undefined],
      ["GET", "/:join_id", undefined],
      ["POST", "/:join_id/add", { words: "apple river stone" }],
      ["POST", "/:join_id/refuse", undefined],
    ] as const
  ).flatMap(([method, suffix, body]) =>
    (
      [
        ["/api/v3/user/runners/joins", "/api/v3/user/runners/joins"],
        [
          "/api/v3/orgs/:org/runners/joins",
          "/api/v3/orgs/acceptance/runners/joins",
        ],
      ] as const
    ).map(([base, path]): Case => ({
      method,
      route: base + suffix,
      name: "a join on a person's own token",
      exact: false,
      async run() {
        const w = fakeWorld();
        await call(
          w,
          method,
          path + suffix.replace(":join_id", "101-" + "ab".repeat(16)),
          {
            auth: "Bearer " + w.accounts.person.token,
            ...(body === undefined ? {} : { body }),
          },
        );
        return w;
      },
    })),
  ),
  // Codespaces secrets at a person's and an organization's level (codespaces-secrets-ops.ts).
  ...(
    [
      ["GET", "", undefined],
      ["GET", "/public-key", undefined],
      ["GET", "/:secret_name", undefined],
      ["PUT", "/:secret_name", { value: "v", selected_repository_ids: [1] }],
      ["DELETE", "/:secret_name", undefined],
      ["GET", "/:secret_name/repositories", undefined],
      ["PUT", "/:secret_name/repositories", { selected_repository_ids: [1] }],
      ["PUT", "/:secret_name/repositories/:repository_id", undefined],
      ["DELETE", "/:secret_name/repositories/:repository_id", undefined],
    ] satisfies readonly (readonly [string, string, object | undefined])[]
  ).flatMap(([method, suffix, body]) =>
    (
      [
        ["/api/v3/user/codespaces/secrets", "/api/v3/user/codespaces/secrets"],
        [
          "/api/v3/orgs/:org/codespaces/secrets",
          "/api/v3/orgs/acceptance/codespaces/secrets",
        ],
        [
          "/api/v3/orgs/:org/actions/secrets",
          "/api/v3/orgs/acceptance/actions/secrets",
        ],
      ] as const
    ).map(([route, path]): Case => ({
      method,
      route: route + suffix,
      name: "a codespace secret's call",
      exact: false,
      async run() {
        const secret = {
          name: "TOKEN",
          createdAt: 0,
          updatedAt: 0,
          updatedBy: 101,
          version: 1,
          visibility: "all",
          place: null,
        };
        const token = await carriedClaim("auth", "codespaces", 1);
        const w = fakeWorld({
          account: (s) =>
            s.path === "/codespaces/claim"
              ? { status: 200, body: { token, by: 101 } }
              : undefined,
          keys: (s) =>
            s.method === "DELETE" ||
            (s.path.endsWith("/repositories") && s.method === "PUT") ||
            /\/repositories\/\d+$/.test(s.path)
              ? { status: 204, body: null }
              : s.path.endsWith("/public-key")
                ? { status: 200, body: { keyId: "1", key: "k" } }
                : s.path.endsWith("/repositories")
                  ? { status: 200, body: { totalCount: 1, repoIds: [1] } }
                  : s.method === "PUT"
                    ? { status: 201, body: { created: true, secret } }
                    : s.path.endsWith("/secrets") ||
                        s.path.includes("/secrets?")
                      ? {
                          status: 200,
                          body: { totalCount: 1, secrets: [secret] },
                        }
                      : { status: 200, body: secret },
        });
        await call(
          w,
          method,
          path +
            suffix
              .replace(":secret_name", "TOKEN")
              .replace(":repository_id", "1"),
          {
            auth: "Bearer " + w.accounts.person.token,
            ...(body === undefined ? {} : { body }),
          },
        );
        return w;
      },
    })),
  ),
  // An organization's Actions variables (org-variables-ops.ts).
  ...(
    [
      ["GET", "", undefined],
      [
        "POST",
        "",
        {
          name: "A",
          value: "v",
          visibility: "selected",
          selected_repository_ids: [1],
        },
      ],
      ["GET", "/:name", undefined],
      ["PATCH", "/:name", { selected_repository_ids: [1] }],
      ["DELETE", "/:name", undefined],
      ["GET", "/:name/repositories", undefined],
      ["PUT", "/:name/repositories", { selected_repository_ids: [1] }],
      ["PUT", "/:name/repositories/:repository_id", undefined],
      ["DELETE", "/:name/repositories/:repository_id", undefined],
    ] satisfies readonly (readonly [string, string, object | undefined])[]
  ).map(([method, suffix, body]): Case => ({
    method,
    route: "/api/v3/orgs/:org/actions/variables" + suffix,
    name: "an organization's variable's call",
    exact: false,
    async run() {
      const variable = {
        name: "A",
        value: "v",
        visibility: "all",
        createdAt: 0,
        updatedAt: 0,
      };
      const token = await carriedClaim("auth", "codespaces", 1);
      const w = fakeWorld({
        account: (s) =>
          s.path === "/codespaces/claim"
            ? { status: 200, body: { token, by: 101 } }
            : undefined,
        keys: (s) =>
          s.method !== "GET"
            ? { status: 204, body: null }
            : s.path.includes("/repositories")
              ? { status: 200, body: { totalCount: 1, repoIds: [1] } }
              : s.path.endsWith("/A")
                ? { status: 200, body: variable }
                : {
                    status: 200,
                    body: { totalCount: 1, variables: [variable] },
                  },
      });
      await call(
        w,
        method,
        "/api/v3/orgs/acceptance/actions/variables" +
          suffix.replace(":name", "A").replace(":repository_id", "1"),
        {
          auth: "Bearer " + w.accounts.person.token,
          ...(body === undefined ? {} : { body }),
        },
      );
      return w;
    },
  })),
  // Which of a person's agents use their secret (codespaces-secrets-ops.ts agentsRoute): a person's level only.
  ...(
    [
      ["GET", "/:secret_name/agents", undefined],
      ["PUT", "/:secret_name/agents", { selected_agent_ids: [2 ** 40 + 1] }],
      ["PUT", "/:secret_name/agents/:agent_id", undefined],
      ["DELETE", "/:secret_name/agents/:agent_id", undefined],
    ] satisfies readonly (readonly [string, string, object | undefined])[]
  ).map(([method, suffix, body]): Case => ({
    method,
    route: "/api/v3/user/codespaces/secrets" + suffix,
    name: "a person's codespace secret's agents",
    exact: false,
    async run() {
      const token = await carriedClaim("auth", "codespaces-user", 101);
      const w = fakeWorld({
        account: (s) =>
          s.path === "/codespaces/claim"
            ? { status: 200, body: { token, by: 101 } }
            : undefined,
        keys: (s) =>
          s.method === "GET"
            ? {
                status: 200,
                body: {
                  totalCount: 1,
                  agentIds: [2 ** 40 + 1],
                  passedOn: false,
                },
              }
            : { status: 204, body: null },
      });
      await call(
        w,
        method,
        "/api/v3/user/codespaces/secrets" +
          suffix
            .replace(":secret_name", "TOKEN")
            .replace(":agent_id", String(2 ** 40 + 1)),
        {
          auth: "Bearer " + w.accounts.person.token,
          ...(body === undefined ? {} : { body }),
        },
      );
      return w;
    },
  })),
  ...(
    [
      // Its bound is an organization's, whose credential is for some repositories (container-calls.test.ts counts it).
      ["POST", "/api/runner/claude", undefined, false],
      ["POST", "/api/runner/claude/used", undefined, true],
      ["POST", "/api/runner/ended", undefined, true],
      ["POST", "/api/runner/ran", undefined, true],
      ["POST", "/api/runner/unsaved", undefined, true],
      // A login call that doesn't verify stops at auth's standing: its bound is a standing agent's.
      ["POST", "/api/runner/claude-login", LOGIN_ASK, false],
      ["PUT", "/api/runner/claude-login", LOGIN_PUT, false],
      ["POST", "/api/runner/claude-login/lease", LOGIN_RENEW, false],
      ["DELETE", "/api/runner/claude-login/lease", { boot: LOGIN_BOOT }, false],
    ] as const
  ).map(
    ([method, path, body, exact]: readonly [
      string,
      string,
      object | undefined,
      boolean,
    ]): Case => ({
      method,
      route: path,
      name: "a container's claim that doesn't verify",
      exact,
      async run() {
        const w = fakeWorld({
          account: () => ({ status: 401, body: { message: "no" } }),
        });
        await call(w, method, path, {
          auth: "Bearer v2.forged.signature",
          headers: { "x-githost-owner": "9" },
          body: body ?? { agent: 9 },
        });
        return w;
      },
    }),
  ),
  {
    method: "POST",
    route: "/api/runner/limited",
    name: "the engine's word that a container stops: auth, its runner, and its agent's Account",
    exact: true,
    async run() {
      const claim = "Bearer " + (await engineClaim("container", 77));
      const w = fakeWorld({
        account: (s) =>
          s.path === "/runner/container" && s.authorization === claim
            ? {
                status: 200,
                body: {
                  seal: runnerSeals.computer,
                  runner: "rn-1",
                  ownerId: 9,
                },
              }
            : s.path === "/session/limited"
              ? { status: 204, body: null }
              : undefined,
        runnerQueue: (s) =>
          s.method === "GET"
            ? { status: 200, body: { runner: { agentId: 77 } } }
            : undefined,
      });
      await call(w, "POST", "/api/runner/limited", {
        auth: claim,
        headers: { "x-githost-owner": "9" },
        body: { ends_at: 600_000 },
      });
      return w;
    },
  },
  {
    method: "POST",
    route: "/api/runner/secrets",
    name: "an agent's in a person's codespace, the most a start asks: whose session it is, its goal's repository, which refuses, then its person's secrets, its home, thirteen repositories, the names in five and their owners', and its saved keys: its home, eight repositories, eight accounts, and whose the repositories are",
    exact: true,
    async run() {
      const claim = "Bearer " + (await engineClaim("codespace-machine", 101));
      const w = fakeWorld({
        account: (s) =>
          s.authorization !== claim
            ? undefined
            : s.path === "/codespaces/machine"
              ? {
                  status: 200,
                  body: {
                    seal: runnerSeals.codespace,
                    runner: "runner-c",
                    ownerId: 101,
                  },
                }
              : s.path === "/codespaces/agent-secrets"
                ? {
                    status: 200,
                    body: {
                      start: {
                        agentId: 7,
                        ownerId: 101,
                        personId: 101,
                        chain: [101],
                        repo: "acceptance/pin",
                        remoteControl: false,
                        remoteControlBy: null,
                        repoOwnerId: 1,
                      },
                    },
                  }
                : s.path === "/codespaces/org-secrets"
                  ? { status: 200, body: { given: true } }
                  : undefined,
        runnerQueue: () => ({ status: 200, body: { agentId: 7 } }),
        repo: SEVERAL.repo,
        repos: SEVERAL.repos,
        tenant: SEVERAL.home,
        keys: (s) =>
          SEVERAL.chosen(s) ??
          SEVERAL.held(s) ??
          (s.path === "/codespaces/start"
            ? {
                status: 200,
                body: {
                  secrets: [
                    {
                      name: s.name === "a1" ? "ORG" : "MINE",
                      box: "b1.x",
                      place: null,
                      shape: null,
                      updatedAt: 1,
                    },
                  ],
                },
              }
            : undefined),
      });
      await call(w, "POST", "/api/runner/secrets", {
        auth: claim,
        headers: {
          "x-githost-owner": "101",
          "x-githost-codespace": "runner-c",
        },
        body: { session: "s-1" },
      });
      return w;
    },
  },
  {
    method: "POST",
    route: "/api/runner/secrets/use",
    name: "a held-back secret's use at the key door by an agent's session in a person's codespace: verify, its queue, auth, its goal's repository, which refuses, then as many as a start asks, and the one level's keys object",
    exact: true,
    async run() {
      const claim = "Bearer " + (await engineClaim("codespace-machine", 101));
      const w = fakeWorld({
        account: (s) =>
          s.authorization !== claim
            ? undefined
            : s.path === "/codespaces/machine"
              ? {
                  status: 200,
                  body: {
                    seal: runnerSeals.codespace,
                    runner: "runner-c",
                    ownerId: 101,
                  },
                }
              : s.path === "/codespaces/agent-secrets"
                ? {
                    status: 200,
                    body: {
                      start: {
                        agentId: 7,
                        ownerId: 101,
                        personId: 101,
                        chain: [101],
                        repo: "acceptance/pin",
                        remoteControl: false,
                        remoteControlBy: null,
                        repoOwnerId: 1,
                      },
                    },
                  }
                : undefined,
        runnerQueue: () => ({ status: 200, body: { agentId: 7 } }),
        repo: SEVERAL.repo,
        repos: SEVERAL.repos,
        tenant: SEVERAL.tenant,
        keys: (s) =>
          SEVERAL.chosen(s) ??
          (s.path === "/codespaces/use"
            ? { status: 200, body: { may: false, message: "no" } }
            : undefined),
      });
      await call(w, "POST", "/api/runner/secrets/use", {
        auth: claim,
        headers: {
          "x-githost-owner": "101",
          "x-githost-codespace": "runner-c",
        },
        body: { secret: "a101:CLOUDFLARE_API_TOKEN", session: "s-1" },
      });
      return w;
    },
  },
  {
    method: "POST",
    route: "/api/runner/secrets/key",
    name: "a key just given to an agent at work in a person's codespace, where another has its name: verify, its queue, auth, whose the key's repository is, and both keys' objects",
    exact: true,
    async run() {
      const w = fakeWorld({
        account: (s) =>
          s.path === "/codespaces/machine"
            ? {
                status: 200,
                body: {
                  seal: runnerSeals.codespace,
                  runner: "runner-c",
                  ownerId: 101,
                },
              }
            : s.path === "/codespaces/agent-secrets"
              ? {
                  status: 200,
                  body: {
                    start: {
                      agentId: 7,
                      ownerId: 101,
                      personId: 101,
                      chain: [101],
                      repo: "acceptance/pin",
                      remoteControl: false,
                      remoteControlBy: null,
                      repoOwnerId: 1,
                    },
                  },
                }
              : undefined,
        runnerQueue: () => ({ status: 200, body: { agentId: 7 } }),
        keys: (s) => ({
          status: 200,
          body: {
            keys: [
              {
                key: s.name + ".1",
                name: "SHIP_KEY",
                hosts: ["api.example.com"],
                shape: { prefix: "", length: 40, alphabet: "base62" },
              },
            ],
            more: false,
            left: [],
          },
        }),
      });
      const r = await call(w, "POST", "/api/runner/secrets/key", {
        auth: "Bearer " + (await engineClaim("codespace-machine", 101)),
        headers: {
          "x-githost-owner": "101",
          "x-githost-codespace": "runner-c",
        },
        body: {
          session: "s-1",
          repoId: 501,
          key: "r501.1",
          instead: "a101.1",
        },
      });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return w;
    },
  },
  {
    method: "POST",
    route: "/api/runner/session-keys/use",
    name: "a saved key's use by an agent's session in a person's codespace: verify, its queue, auth, whose the key's repository is, and its keys object",
    exact: true,
    async run() {
      const claim = "Bearer " + (await engineClaim("codespace-machine", 101));
      const w = fakeWorld({
        account: (s) =>
          s.path === "/codespaces/machine"
            ? {
                status: 200,
                body: {
                  seal: runnerSeals.codespace,
                  runner: "runner-c",
                  ownerId: 101,
                },
              }
            : s.path === "/codespaces/agent-secrets"
              ? {
                  status: 200,
                  body: {
                    start: {
                      agentId: 7,
                      ownerId: 101,
                      personId: 101,
                      chain: [101],
                      repo: "acceptance/pin",
                      remoteControl: false,
                      remoteControlBy: null,
                      repoOwnerId: 1,
                    },
                  },
                }
              : undefined,
        runnerQueue: () => ({ status: 200, body: { agentId: 7 } }),
        keys: () => ({
          status: 200,
          body: { answers: [{ may: false, message: "no" }] },
        }),
      });
      const r = await call(w, "POST", "/api/runner/session-keys/use", {
        auth: claim,
        headers: {
          "x-githost-owner": "101",
          "x-githost-codespace": "runner-c",
        },
        body: { session: "s-1", repoId: 501, use: { key: "r501.1" } },
      });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return w;
    },
  },
  {
    method: "POST",
    route: "/api/runner/ci/take",
    name: "a computer takes a workflow job, which its repository hands over",
    exact: true,
    async run() {
      const w = fakeWorld({
        account: (s) =>
          s.path === "/runner/verify"
            ? {
                status: 200,
                body: {
                  seal: runnerSeals.computer,
                  runner: "rn-1",
                  ownerId: 9,
                },
              }
            : undefined,
        repo: (s) =>
          s.path === "/ci/computer-jobs/7/take"
            ? { status: 200, body: { jobId: 7 } }
            : undefined,
      });
      const r = await call(w, "POST", "/api/runner/ci/take", {
        auth: "Bearer " + RUNNER_CREDENTIAL,
        body: { repoId: "501", jobId: 7 },
      });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return w;
    },
  },
  {
    method: "GET",
    route: "/api/runner/channel",
    // The fakes hand over no socket. Its queue is asked once, and the socket is in that answer.
    name: "a computer's socket, which its queue refuses",
    exact: true,
    async run() {
      const w = runnerWorld();
      const r = await call(w, "GET", "/api/runner/channel", {
        auth: "Bearer " + RUNNER_CREDENTIAL,
        headers: { Upgrade: "websocket" },
      });
      expect(r.status, JSON.stringify(r.body)).toBe(409);
      return w;
    },
  },
  {
    method: "GET",
    route: "/api/runner/door/:id",
    // A computer dialing back for one call into its machine door: verify, then its own queue, once.
    name: "a computer's dial-back to its door, at its own queue",
    exact: true,
    async run() {
      const w = runnerWorld();
      const r = await call(w, "GET", "/api/runner/door/" + "ab".repeat(32), {
        auth: "Bearer " + RUNNER_CREDENTIAL,
        headers: { Upgrade: "websocket" },
      });
      // Nobody waits for that id there.
      expect(r.status, JSON.stringify(r.body)).toBe(404);
      return w;
    },
  },
  {
    method: "GET",
    route: "/api/runner/codespace",
    name: "what a codespace is opened on: verify, its person's Account, the repository's name",
    exact: true,
    async run() {
      const w = fakeWorld({
        account: (s) =>
          s.path === "/runner/verify"
            ? {
                status: 200,
                body: {
                  seal: runnerSeals.computer,
                  runner: "rn-1",
                  ownerId: 9,
                },
              }
            : s.path === "/codespaces/opened"
              ? {
                  status: 200,
                  body: {
                    name: "harbor",
                    page: "https://githost.example/codespaces/harbor-1x",
                    git: { name: "Mara", email: "9+mara@noreply.example" },
                    on: { repoId: 501, ref: "main" },
                    refused: null,
                    devcontainer: null,
                  },
                }
              : undefined,
      });
      const r = await call(w, "GET", "/api/runner/codespace", {
        auth: "Bearer " + RUNNER_CREDENTIAL,
      });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return w;
    },
  },
  {
    method: "POST",
    route: "/api/runner/devcontainer",
    name: "a devcontainer.json as it is on the machine: verify, and nothing more",
    exact: true,
    async run() {
      const w = fakeWorld({
        account: (s) =>
          s.path === "/runner/verify"
            ? {
                status: 200,
                body: {
                  seal: runnerSeals.computer,
                  runner: "rn-1",
                  ownerId: 9,
                },
              }
            : undefined,
      });
      const r = await call(w, "POST", "/api/runner/devcontainer", {
        auth: "Bearer " + RUNNER_CREDENTIAL,
        body: { path: ".devcontainer.json", text: "{}" },
      });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return w;
    },
  },
  {
    method: "DELETE",
    route: "/api/runner",
    name: "a computer removes itself, on its credential",
    exact: true,
    async run() {
      const w = fakeWorld({
        account: (s) =>
          s.path === "/runner/verify"
            ? {
                status: 200,
                body: {
                  seal: runnerSeals.computer,
                  runner: "rn-1",
                  ownerId: 9,
                },
              }
            : s.path === "/runner/leave"
              ? { status: 204, body: null }
              : undefined,
        runnerQueue: (s) =>
          s.path === "/revoke" ? { status: 204, body: null } : undefined,
      });
      const r = await call(w, "DELETE", "/api/runner", {
        auth: "Bearer " + RUNNER_CREDENTIAL,
      });
      expect(r.status, JSON.stringify(r.body)).toBe(204);
      return w;
    },
  },
  {
    method: "DELETE",
    route: "/api/runner",
    name: "a computer whose leave auth refuses after verify: the limiter in place of the queue",
    exact: true,
    async run() {
      const w = fakeWorld({
        account: (s) =>
          s.path === "/runner/verify"
            ? {
                status: 200,
                body: {
                  seal: runnerSeals.computer,
                  runner: "rn-1",
                  ownerId: 9,
                },
              }
            : s.path === "/runner/leave"
              ? {
                  status: 401,
                  body: { type: "bad_credentials", message: "Bad credentials" },
                }
              : undefined,
      });
      const r = await call(w, "DELETE", "/api/runner", {
        auth: "Bearer " + RUNNER_CREDENTIAL,
      });
      expect(r.status, JSON.stringify(r.body)).toBe(401);
      return w;
    },
  },
  // Joining a computer with a code (runner/runner-join.ts): the limiter, then auth.
  ...(
    [
      [
        "/api/runner/join",
        {
          code: JOIN_CODE,
          secret: "5e".repeat(32),
          name: "laptop",
          system: "",
          capacity: null,
        },
      ],
      [
        "/api/runner/join/answer",
        { join: JOIN_ID, secret: "5e".repeat(32), yes: true },
      ],
      ["/api/runner/join/collect", { join: JOIN_ID, secret: "5e".repeat(32) }],
    ] as const
  ).map(([route, body]): Case => ({
    method: "POST",
    route,
    name: "a computer joining with a code",
    exact: true,
    async run() {
      const w = fakeWorld({
        account: (s) =>
          s.path.startsWith("/joins/" + JOIN_ID + "/")
            ? { status: 200, body: { state: "waiting" } }
            : undefined,
      });
      const r = await call(w, "POST", route, { body });
      expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
      return w;
    },
  })),
  ...RUNNER_CALLS.map(([method, route, path, body, exact]): Case => ({
    method,
    route,
    name: "a runner's call, on its credential",
    exact,
    async run() {
      const w = runnerWorld();
      const r = await call(w, method, path, {
        auth: "Bearer " + RUNNER_CREDENTIAL,
        ...(typeof body === "string"
          ? { raw: body, headers: await stated(body) }
          : { body }),
      });
      // 200, or 204 for an answer that has no body (a keep's).
      expect([200, 204], JSON.stringify(r.body)).toContain(r.status);
      return w;
    },
  })),
  ...[
    ...ISSUE_CALLS,
    ...PULL_CALLS,
    ...CI_CALLS,
    ...RELEASE_CALLS,
    ...DEPLOYMENT_CALLS,
    ...HOOK_CALLS,
    ...ORG_HOOK_CALLS,
    ...ACCOUNT_CALLS,
    ...USER_INBOX_CALLS,
    ...USER_AGENTS_CALLS,
    ...CODESPACES_CALLS,
    ...DELETED_CALLS,
  ].map(([method, route, path, body]): Case => ({
    method,
    route,
    name: "a person's issue call",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, method, path, {
        auth: "Bearer " + w.accounts.person.token,
        ...(body === undefined ? {} : { body }),
      });
      return w;
    },
  })),
  {
    method: "GET",
    route: "/api/v3/user/tokens/:token_id/agents",
    name: "the agents a token made",
    exact: false,
    async run() {
      const w = fakeWorld({ account: tokenAccount });
      const r = await call(
        w,
        "GET",
        "/api/v3/user/tokens/" + TOKEN_ID + "/agents",
        { auth: "Bearer " + w.accounts.person.token },
      );
      expect(r.status).toBe(200);
      return w;
    },
  },
  // Fine-grained tokens (tokens-ops.ts): the caller's own, and an agent's by its login.
  ...(
    [
      ["GET", "", "", undefined],
      [
        "POST",
        "",
        "",
        { name: "t", permissions: {}, repositories: ["acceptance/pin"] },
      ],
      [
        "PATCH",
        "/:token_id",
        "/" + TOKEN_ID,
        { name: "ci", repositories: ["acceptance/pin"] },
      ],
      ["DELETE", "/:token_id", "/" + TOKEN_ID, undefined],
    ] as const
  ).flatMap(([method, suffix, rest, body]) =>
    (
      [
        ["/api/v3/user/tokens", "/api/v3/user/tokens"],
        ["/api/v3/users/:login/tokens", "/api/v3/users/mona/scout/tokens"],
      ] as const
    ).map(([base, path]): Case => ({
      method,
      route: base + suffix,
      name: "a token's call",
      // One under: the caller's worst (a cached seal that no longer opens) isn't this cold one.
      exact: false,
      async run() {
        const w = fakeWorld({ account: tokenAccount });
        const r = await call(w, method, path + rest, {
          auth: "Bearer " + w.accounts.person.token,
          ...(body === undefined ? {} : { body }),
        });
        expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
        return w;
      },
    })),
  ),
  // An agent's sessions (sessions-ops.ts): each reaches its bound on the live session.
  ...(
    [
      ["GET", "", "", undefined, "person"],
      ["POST", "", "", { message: "go" }, "person"],
      ["PATCH", "/:session_id", "/" + SESSION, { goal: null }, "person"],
      ["POST", "/:session_id/renew", "/" + SESSION + "/renew", {}, "person"],
      [
        "POST",
        "/:session_id/cancel",
        "/" + SESSION + "/cancel",
        undefined,
        "person",
      ],
      [
        "POST",
        "/:session_id/wake",
        "/" + SESSION + "/wake",
        undefined,
        "person",
      ],
      ["GET", "/:session_id", "/" + SESSION, undefined, "person"],
      [
        "GET",
        "/:session_id/conversation",
        "/" + SESSION + "/conversation?find=tide",
        undefined,
        "person",
      ],
      [
        "GET",
        "/:session_id/transcript",
        "/" + SESSION + "/transcript",
        undefined,
        "person",
      ],
      [
        "GET",
        "/:session_id/transcript/pictures/:sha256",
        "/" + SESSION + "/transcript/pictures/" + "a".repeat(64),
        undefined,
        "person",
      ],
      [
        "GET",
        "/:session_id/transcript/subagents/:call",
        "/" + SESSION + "/transcript/subagents/toolu_1",
        undefined,
        "person",
      ],
      [
        "GET",
        "/:session_id/changes",
        "/" + SESSION + "/changes",
        undefined,
        "person",
      ],
      [
        "GET",
        "/:session_id/transcript.jsonl",
        "/" + SESSION + "/transcript.jsonl",
        undefined,
        "person",
      ],
      [
        "POST",
        "/:session_id/usage",
        "/" + SESSION + "/usage",
        { turns: [] },
        "agent",
      ],
    ] as const
  ).map(([method, suffix, rest, body, who]): Case => ({
    method,
    route: "/api/v3/users/:agent/sessions" + suffix,
    name: "an agent's sessions",
    // One under: the caller's worst (a cached seal that no longer opens) isn't this cold one.
    exact: false,
    async run() {
      const w = fakeWorld({ account: sessionAccount });
      const r = await call(
        w,
        method,
        "/api/v3/users/mona/scout/sessions" + rest,
        {
          auth: "Bearer " + w.accounts[who].token,
          ...(body === undefined ? {} : { body }),
        },
      );
      expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
      return w;
    },
  })),
  // What agents say they're on (statuses-ops.ts).
  {
    method: "POST",
    route: "/api/v3/user/statuses",
    name: "an agent says what it's on",
    // One under: the caller's worst (a cached seal that no longer opens) isn't this cold one.
    exact: false,
    async run() {
      const refusing = fakeWorld();
      const refused = await call(refusing, "POST", "/api/v3/user/statuses", {
        auth: "Bearer " + refusing.accounts.agent.token,
        body: { text: "On it", mood: "ok" },
      });
      expect(refused.status).toBe(422);
      expect(refused.body).toMatchObject({
        message: 'unknown field "mood": this takes text',
      });
      expect(refusing.sent.filter((s) => s.to === "tenant")).toEqual([]);
      const w = fakeWorld();
      const r = await call(w, "POST", "/api/v3/user/statuses", {
        auth: "Bearer " + w.accounts.agent.token,
        body: {
          // A status is just text: the issue it names first indexes it.
          text: "Moving the carriers for acceptance/pin#7",
        },
      });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      expect(r.body).toEqual({
        ...SAID,
        readers:
          "Anyone can read this. Start with a sentence anybody could follow: what you're doing, and what it will do for people. Details for colleagues come after it.",
      });
      expect(
        w.sent.find((s) => s.to === "tenant" && s.path === "/statuses")?.body,
      ).toEqual({
        text: "Moving the carriers for acceptance/pin#7",
        issue: { repoId: 501, repo: "acceptance/pin", number: 7 },
        copies: [],
      });
      return w;
    },
  },
  {
    method: "GET",
    route: "/api/v3/users/:agent/statuses/newest",
    name: "the newest an agent said that someone who doesn't read its statuses may read, from the repositories its home names",
    // One under, as the other statuses' reads.
    exact: false,
    async run() {
      const w = fakeWorld();
      // Signed in, as a person its home says doesn't read its statuses: every call the bound counts.
      const r = await call(
        w,
        "GET",
        "/api/v3/users/mona/scout/statuses/newest",
        {
          auth: "Bearer " + w.accounts.person.token,
        },
      );
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body).toEqual({
        id: 4,
        at: "2026-12-03T00:00:00.000Z",
        agent: "mona/scout",
        text: "On the carriers",
        issue: { repository_id: 501, repo: "acceptance/pin", number: 7 },
      });
      expect(
        w.sent.filter(
          (s) => s.to === "repo" && /^\/statuses\/\d+\/4$/.test(s.path),
        ),
      ).toHaveLength(4);
      return w;
    },
  },
  ...(
    [
      ["/api/v3/users/:agent/statuses", "/api/v3/users/mona/scout/statuses"],
      [
        "/api/v3/users/:login/statuses/agents",
        "/api/v3/users/mona/statuses/agents",
      ],
      [
        "/api/v3/users/:login/statuses/latest",
        "/api/v3/users/mona/statuses/latest",
      ],
    ] as const
  ).map(([route, path]): Case => ({
    method: "GET",
    route,
    name: "what agents said they were on",
    // One under, as above.
    exact: false,
    async run() {
      const w = fakeWorld();
      const r = await call(w, "GET", path, {
        auth: "Bearer " + w.accounts.person.token,
      });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body).toEqual(
        path.endsWith("latest")
          ? [{ agent: "mona/scout", status: SAID }]
          : [SAID, { ...SAID, id: 3, text: "In the vault", issue: null }],
      );
      return w;
    },
  })),
  ...(
    [
      [
        "/api/v3/users/:agent/timeline",
        "/api/v3/users/mona/scout/timeline?with=mona",
      ],
      [
        "/api/v3/users/:agent/timeline",
        "/api/v3/users/mona/scout/timeline?kinds=status,message,session&told=steering",
      ],
      [
        "/api/v3/users/:login/timeline/agents",
        "/api/v3/users/mona/timeline/agents",
      ],
    ] as const
  ).map(([route, path]): Case => ({
    method: "GET",
    route,
    name: "an agent's timeline: what it was told and did",
    exact: false,
    async run() {
      const w = fakeWorld({ account: agentAccount });
      const r = await call(w, "GET", path, {
        auth: "Bearer " + w.accounts.person.token,
      });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body).toEqual({
        events: [
          {
            id: "m7",
            at: "2026-12-03T00:00:00.002Z",
            agent: "mona/scout",
            kind: "message",
            direction: "received",
            from: {
              login: "acceptance",
              type: "User",
              avatar_url: ORIGIN + "/avatars/acceptance",
            },
            via: "agent-programs",
            to: {
              login: "mona/scout",
              type: "Bot",
              avatar_url: ORIGIN + "/avatars/mona/scout",
            },
            text: "Move the carriers first.",
            session: null,
            steering: true,
            read_at: "2026-12-03T00:00:00.003Z",
            read_in: { session: "s-1", at: "2026-12-03T00:00:00.003Z" },
          },
          {
            id: "p501.9",
            at: "2026-12-03T00:00:00.001Z",
            agent: "mona/scout",
            kind: "push",
            repository: "acceptance/pin",
            ref: "refs/heads/carriers",
            before: null,
            after: "a".repeat(40),
          },
          {
            id: "a3",
            at: "2026-12-02T23:59:59.999Z",
            agent: "mona/scout",
            kind: "act",
            act: "act-1",
            what: "stop",
            by: { login: "acceptance", type: "User" },
            admin: false,
            session: null,
            why: null,
            before: null,
            after: { at: Date.UTC(2026, 11, 3) - 1, by: 1, rank: 0 },
          },
          {
            id: "a2",
            at: "2026-12-02T00:00:00.000Z",
            agent: "mona/scout",
            kind: "act",
            act: "act-0",
            what: "goal",
            by: { login: "acceptance", type: "User" },
            admin: false,
            session: null,
            why: null,
            before: null,
            after: { version: 1, state: "working" },
            // One agent's has the words; several agents' together, the act alone.
            ...(path.includes("agents")
              ? {}
              : {
                  goal: {
                    id: 2,
                    sentence: "The carriers are moved",
                    body: "Start with the pin.",
                    issue: { repository: "acceptance/pin", number: 3 },
                  },
                }),
          },
          {
            id: "n4",
            at: "2026-12-02T23:59:59.998Z",
            agent: "mona/scout",
            kind: "session",
            session: "s-1",
            state: "none",
            cause: "stopped",
            first: false,
          },
        ],
        next: null,
        // One agent's whole read: its unheard notes, and whether the caller may send it one.
        ...(path.includes("told=")
          ? { unread_steering: 1, viewer: { can_steer: true } }
          : {}),
      });
      const asked = w.sent.find(
        (s) => s.to === "tenant" && s.path.startsWith("/timeline"),
      );
      // A person's agents together are every agent at their home; an agent's, the ones it made.
      expect(asked?.path).toContain(
        path.includes("agents")
          ? "all=1"
          : path.includes("told=")
            ? "told=steering"
            : "with=",
      );
      return w;
    },
  })),
  {
    method: "GET",
    route: "/api/v3/repos/:owner/:repo/agent-statuses",
    name: "what agents said about an issue, one of them removed",
    exact: false,
    async run() {
      const w = fakeWorld();
      const r = await call(w, "GET", PIN_ + "/agent-statuses?issue=7", {
        auth: "Bearer " + w.accounts.person.token,
      });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body).toEqual([
        {
          id: 4,
          at: "2026-12-03T00:00:00.000Z",
          agent: "mona/scout",
          text: "",
          issue: { repository_id: 501, repo: "acceptance/pin", number: 7 },
          removed: { by: "mona", at: "2026-12-04T00:00:00.000Z" },
        },
      ]);
      expect(r.headers.get("link")).toContain("before=4");
      expect(w.sent.some((s) => s.path === "/statuses?number=7&limit=30")).toBe(
        true,
      );
      return w;
    },
  },
  {
    method: "GET",
    route: "/api/v3/orgs/:org/agents/now",
    name: "what an organization's agents are doing, one copy for a stranger and someone signed in",
    exact: false,
    async run() {
      const w = fakeWorld();
      const get = (auth?: string) =>
        call(
          w,
          "GET",
          "/api/v3/orgs/acceptance/agents/now",
          auth === undefined ? {} : { auth },
        );
      const r = await get();
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body).toEqual([
        {
          id: 4,
          at: "2026-12-03T00:00:00.000Z",
          agent: { id: 2 ** 40 + 1025, login: "mona/scout" },
          text: "On the carriers",
          issue: { repository_id: 501, repo: "acceptance/pin", number: 7 },
        },
      ]);
      expect(r.headers.get("cache-control")).toBe("private, no-cache");
      expect(w.now.keys.length).toBe(1);
      expect(w.anon.keys).toEqual([]);
      expect((await get("Bearer " + w.accounts.person.token)).body).toEqual(
        r.body,
      );
      expect(w.sent.filter((s) => s.path === "/statuses/shown").length).toBe(1);
      // A person has no such list.
      expect(
        (await call(w, "GET", "/api/v3/orgs/mona/agents/now")).status,
      ).toBe(404);
      return w;
    },
  },
  ...(["person", null] as const).map((who): Case => ({
    method: "GET",
    route: "/api/v3/repos/:owner/:repo/agents/now",
    name:
      "what a repository's agents are doing, " +
      (who === null ? "to a stranger" : "signed in"),
    exact: false,
    async run() {
      const w = fakeWorld({
        service: (s) =>
          s.path === "/-/vis/acceptance/pin"
            ? { status: 200, body: { public: true, repoId: 501 } }
            : undefined,
      });
      const get = (q = "") =>
        call(
          w,
          "GET",
          PIN_ + "/agents/now" + q,
          who === null ? {} : { auth: "Bearer " + w.accounts[who].token },
        );
      const r = await get();
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body).toEqual([
        {
          id: 4,
          at: "2026-12-03T00:00:00.000Z",
          agent: { id: 2 ** 40 + 1025, login: "mona/scout" },
          text: "On the carriers",
          issue: { repository_id: 501, repo: "acceptance/pin", number: 7 },
        },
      ]);
      const reads = () => w.sent.filter((s) => s.path === "/agents/now").length;
      expect(reads()).toBe(1);
      // A stranger is charged to the page's own limit, never their 60 a minute.
      expect(w.now.keys.length).toBe(who === null ? 1 : 0);
      expect(w.anon.keys).toEqual([]);
      const first = w.subrequests();
      const made = w.sent.length;
      // The next stranger gets the copy kept: the repository isn't asked again.
      expect((await get("?page=2")).body).toEqual([]);
      expect(reads()).toBe(who === null ? 1 : 2);
      // Nor the owner's Tenant: whether it's still public is all that's asked.
      if (who === null)
        expect(
          w.sent
            .slice(made)
            .filter((s) => s.to !== "directory" && s.to !== "facts")
            .map((s) => s.path),
        ).toEqual(["/-/vis/acceptance/pin"]);
      expect(w.subrequests() - first).toBeLessThanOrEqual(first);
      // Where the page isn't open to them, strangers share the refusal too.
      if (who === null) {
        const shut = fakeWorld({
          service: (x) =>
            x.path === "/-/vis/acceptance/pin"
              ? { status: 200, body: { public: true, repoId: 502 } }
              : undefined,
          repo: (x) =>
            x.path === "/agents/now"
              ? {
                  status: 404,
                  body: { type: "not-found", message: "Not Found" },
                }
              : undefined,
        });
        for (let i = 0; i < 3; i++)
          expect((await call(shut, "GET", PIN_ + "/agents/now")).status).toBe(
            404,
          );
        expect(shut.sent.filter((x) => x.path === "/agents/now").length).toBe(
          1,
        );
      }
      w.sent.length = 0;
      return w;
    },
  })),
  ...(
    [
      [
        "/api/v3/users/:agent/statuses/:id",
        "/api/v3/users/mona/scout/statuses/4",
        "/statuses/4",
      ],
      [
        "/api/v3/repos/:owner/:repo/agent-statuses/:agent/:id",
        PIN_ + "/agent-statuses/mona%2Fscout/4",
        "/statuses/101/4",
      ],
    ] as const
  ).map(([route, path, sent]): Case => ({
    method: "DELETE",
    route,
    name: "a status removed",
    exact: false,
    async run() {
      const w = fakeWorld();
      const r = await call(w, "DELETE", path, {
        auth: "Bearer " + w.accounts.person.token,
      });
      expect(r.status, JSON.stringify(r.body)).toBe(204);
      expect(
        w.sent.filter((s) => s.method === "DELETE").map((s) => s.path),
      ).toEqual([sent]);
      return w;
    },
  })),
  {
    method: "POST",
    route: "/api/v3/user/sessions/:session_id/usage",
    name: "the caller's own usage report",
    // One under: the caller's worst (a cached seal that no longer opens) isn't this cold one.
    exact: false,
    async run() {
      const w = fakeWorld({ account: sessionAccount });
      const r = await call(
        w,
        "POST",
        "/api/v3/user/sessions/" + SESSION + "/usage",
        {
          auth: "Bearer " + w.accounts.agent.token,
          body: { turns: [] },
        },
      );
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return w;
    },
  },
  {
    method: "POST",
    route: "/api/v3/orgs/:org/agents/placeholders",
    name: "a placeholder for an identity from before githost",
    exact: false,
    async run() {
      const w = fakeWorld({
        account: (s) =>
          s.path === "/agents/placeholders"
            ? {
                status: 201,
                body: {
                  agent: {
                    accountId: 2 ** 40 + 7,
                    ownerId: 3,
                    name: "sweep-account",
                    login: "octo-org/sweep-account",
                    revoked: false,
                  },
                  created: true,
                },
              }
            : undefined,
      });
      const r = await call(
        w,
        "POST",
        "/api/v3/orgs/octo-org/agents/placeholders",
        {
          auth: "Bearer " + w.accounts.person.token,
          body: { name: "sweep-account" },
        },
      );
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      return w;
    },
  },
  {
    method: "POST",
    route: "/api/v3/user/sessions/:session_id/web-session",
    name: "a session's browser sign-in link (docs/api/runners.md)",
    // One under: the caller's worst (a cached seal that no longer opens) isn't this cold one.
    exact: false,
    async run() {
      const w = fakeWorld({ account: sessionAccount });
      const r = await call(
        w,
        "POST",
        "/api/v3/user/sessions/" + SESSION + "/web-session",
        { auth: "Bearer " + w.accounts.agent.token },
      );
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      return w;
    },
  },
  {
    method: "POST",
    route: "/api/v3/user/web-session",
    name: "a person's browser sign-in link (docs/api/runners.md)",
    // One under: the caller's worst (a cached seal that no longer opens) isn't this cold one.
    exact: false,
    async run() {
      const w = fakeWorld({ account: sessionAccount });
      const r = await call(w, "POST", "/api/v3/user/web-session", {
        auth: "Bearer " + w.accounts.person.token,
      });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      return w;
    },
  },
  // An agent's budget, its adoption, and a message (sessions-ops.ts, principals-ops.ts, messages-ops.ts).
  ...(
    [
      [
        "GET",
        "/api/v3/users/:agent/budget",
        "/api/v3/users/mona/scout/budget",
        undefined,
      ],
      [
        "POST",
        "/api/v3/users/:agent/budget",
        "/api/v3/users/mona/scout/budget",
        { amount_usd: 1 },
      ],
      [
        "PUT",
        "/api/v3/users/:agent/budget",
        "/api/v3/users/mona/scout/budget",
        { budget_usd: 3, was_usd: 5 },
      ],
      [
        "GET",
        "/api/v3/users/:agent/usage",
        "/api/v3/users/mona/scout/usage",
        undefined,
      ],
      [
        "PUT",
        "/api/v3/users/:agent/bio",
        "/api/v3/users/mona/scout/bio",
        { bio: "Keeps clones fast." },
      ],
      [
        "GET",
        "/api/v3/users/:agent/goal",
        "/api/v3/users/mona/scout/goal",
        undefined,
      ],
      [
        "PUT",
        "/api/v3/users/:agent/goal",
        "/api/v3/users/mona/scout/goal",
        { sentence: "Keep main green" },
      ],
      [
        "DELETE",
        "/api/v3/users/:agent/goal",
        "/api/v3/users/mona/scout/goal",
        undefined,
      ],
      [
        "GET",
        "/api/v3/users/:agent/goal/history",
        "/api/v3/users/mona/scout/goal/history",
        undefined,
      ],
      [
        "POST",
        "/api/v3/users/:agent/goal/claim",
        "/api/v3/users/mona/scout/goal/claim",
        {},
      ],
      [
        "POST",
        "/api/v3/users/:agent/goal/calls",
        "/api/v3/users/mona/scout/goal/calls",
        { verdict: "done", reason: "It is." },
      ],
      [
        "GET",
        "/api/v3/users/:agent/questions",
        "/api/v3/users/mona/scout/questions",
        undefined,
      ],
      [
        "POST",
        "/api/v3/users/:agent/questions/:id/answer",
        "/api/v3/users/mona/scout/questions/0123456789abcdef0123/answer",
        { digest: "ab".repeat(32), answer: "yes" },
      ],
      [
        "GET",
        "/api/v3/users/:agent/usage/goals",
        "/api/v3/users/mona/scout/usage/goals",
        undefined,
      ],
      [
        "GET",
        "/api/v3/users/:agent/model",
        "/api/v3/users/mona/scout/model",
        undefined,
      ],
      [
        "PUT",
        "/api/v3/users/:agent/model",
        "/api/v3/users/mona/scout/model",
        { effort: "high" },
      ],
      [
        "PUT",
        "/api/v3/user/suspended_agents",
        "/api/v3/user/suspended_agents",
        undefined,
      ],
      [
        "GET",
        "/api/v3/user/suspended_agents",
        "/api/v3/user/suspended_agents",
        undefined,
      ],
      [
        "DELETE",
        "/api/v3/user/suspended_agents",
        "/api/v3/user/suspended_agents",
        undefined,
      ],
      [
        "GET",
        "/api/v3/users/:agent/suspended",
        "/api/v3/users/mona/scout/suspended",
        undefined,
      ],
      [
        "PUT",
        "/api/v3/users/:agent/suspended",
        "/api/v3/users/mona/scout/suspended",
        undefined,
      ],
      [
        "DELETE",
        "/api/v3/users/:agent/suspended",
        "/api/v3/users/mona/scout/suspended",
        undefined,
      ],
      [
        "POST",
        "/api/v3/users/:agent/remove",
        "/api/v3/users/mona/scout/remove",
        { path: "program/.git" },
      ],
      [
        "POST",
        "/api/v3/users/:agent/adopt",
        "/api/v3/users/acceptance/w/adopt",
        undefined,
      ],
      [
        "POST",
        "/api/v3/users/:login/messages",
        "/api/v3/users/mona/messages",
        { text: "hi" },
      ],
      [
        "GET",
        "/api/v3/users/:login/messages/:id",
        "/api/v3/users/mona/messages/0a1b",
        undefined,
      ],
    ] as const
  ).map(([method, route, path, body]): Case => ({
    method,
    route,
    name: "a person's call on an agent or an account",
    // One under: the caller's worst (a cached seal that no longer opens) isn't this cold one.
    exact: false,
    async run() {
      const w = fakeWorld({ account: agentAccount, inbox: messageInbox });
      const r = await call(w, method, path, {
        auth: "Bearer " + w.accounts.person.token,
        ...(body === undefined ? {} : { body }),
      });
      expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
      return w;
    },
  })),
  ...PRINCIPAL_CALLS.map(([route, path, body]): Case => ({
    method: "POST",
    route,
    name: "a person's call",
    // The caller's worst (a cached seal that no longer opens) isn't this cold one.
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "POST", path, {
        auth: "Bearer " + w.accounts.person.token,
        body,
      });
      return w;
    },
  })),
  {
    method: "POST",
    route: "/api/graphql",
    name: "gh pr view's text, the costliest gh reads (test/graphql.test.ts holds every gh text to its plan)",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "POST", "/api/graphql", {
        auth: "Bearer " + w.accounts.person.token,
        body: {
          query:
            "query($id:ID!){ node(id:$id){ ...on PullRequest{ number title commits(last:1){ nodes{ commit{ statusCheckRollup{ state } } } } } } }",
          variables: {
            id: nodeId(
              "PullRequest",
              { id: 501, owner: "acceptance", name: "pin" },
              5,
            ),
          },
        },
      });
      return w;
    },
  },
  ...REST_PATHS.map(([route, path]): Case => ({
    method: "GET",
    route,
    name: "a person's read",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "GET", path, {
        auth: "Bearer " + w.accounts.person.token,
      });
      return w;
    },
  })),
];

describe("each route's subrequest bound", () => {
  for (const c of CASES)
    it(c.method + " " + c.route + ": " + c.name, async () => {
      const w = await c.run();
      // A refusal under a repository's path is checked once more on its way out.
      const named = /^\/api\/(v3\/)?repos\/:owner\/:repo(\/|$)/.test(c.route);
      const refused = named && lastStatus(w) >= 400;
      // Who may know of it is asked beside the route.
      const beside = named && !c.exact;
      const bound =
        boundOf(c.method, c.route) +
        (refused ? REFUSAL_CALLS : 0) +
        (beside ? BESIDE_CALLS : 0);
      if (c.exact) expect(w.subrequests()).toBe(bound - (c.spare ?? 0));
      else expect(w.subrequests()).toBeLessThanOrEqual(bound);
    });

  it("every route in the table has a case", () => {
    const covered = new Set(CASES.map((c) => c.method + " " + c.route));
    for (const r of API_ROUTES)
      expect(covered.has(r.method + " " + r.path), r.path).toBe(true);
  });

  it("the notifications area's bounds are the caller's 2 and rest's own BOUNDS", () => {
    const B = NotificationsRest.BOUNDS;
    expect(
      Object.fromEntries(
        REST_ROUTES.filter((r) => notificationsRoute(r.path)).map((r) => [
          r.method + " " + r.path,
          r.subrequests,
        ]),
      ),
    ).toEqual({
      ["GET " + N_]: CALLER + Math.max(B.listNotifications, B.takeDelivery),
      ["PUT " + N_]: CALLER + B.markAllRead,
      ["GET " + N_ + "/count"]: CALLER + B.countNotifications,
      ["GET " + N_ + "/threads/:thread_id"]: CALLER + B.getThread,
      ["PATCH " + N_ + "/threads/:thread_id"]: CALLER + B.markThreadRead,
      ["DELETE " + N_ + "/threads/:thread_id"]: CALLER + B.markThreadDone,
      ["GET " + N_ + "/threads/:thread_id/subscription"]:
        CALLER + B.getThreadSubscription,
      ["PUT " + N_ + "/threads/:thread_id/subscription"]:
        CALLER + B.setThreadSubscription,
      ["DELETE " + N_ + "/threads/:thread_id/subscription"]:
        CALLER + B.deleteThreadSubscription,
      ["POST " + N_ + "/deliveries/:delivery_id/ack"]: CALLER + B.ackDelivery,
      ["POST " + N_ + "/read"]: CALLER + B.readSubject,
      ["GET " + R_ + "/notifications"]: CALLER + B.repoNotifications,
      ["PUT " + R_ + "/notifications"]: CALLER + B.markRepoRead,
      ["GET /api/v3/user/notices"]: CALLER + B.listNotices,
      ["GET /api/v3/user/ready"]: CALLER + ReadyRest.BOUNDS.listReady,
    });
  });

  it("deleted repositories: the caller's 2 and rest's deleted BOUNDS", () => {
    const B = DeletedRest.BOUNDS;
    expect(
      Object.fromEntries(
        REST_ROUTES.filter((r) => deletedRoute(r.path)).map((r) => [
          r.method + " " + r.path,
          r.subrequests,
        ]),
      ),
    ).toEqual({
      "GET /api/v3/user/deleted-repos": CALLER + B.viewerDeletedRepos,
      "GET /api/v3/orgs/:org/deleted-repos": CALLER + B.deletedRepos,
      "POST /api/v3/deleted-repos/:id/restore": CALLER + B.restoreDeletedRepo,
      "DELETE /api/v3/deleted-repos/:id": CALLER + B.purgeDeletedRepo,
      "POST /api/v3/repos/:owner/:repo/restore": CALLER + B.restoreRepoNamed,
      "GET /api/v3/user/deleted-projects": CALLER + B.viewerDeletedProjects,
      "GET /api/v3/orgs/:org/deleted-projects": CALLER + B.deletedProjects,
      "POST /api/v3/deleted-projects/:id/restore": CALLER + DeletedProjects.ONE,
      "DELETE /api/v3/deleted-projects/:id": CALLER + DeletedProjects.ONE,
    });
  });

  it("the caller's own agents: the caller's 2 and rest's agents BOUNDS", () => {
    expect(
      Object.fromEntries(
        REST_ROUTES.filter((r) => userAgentsRoute(r.method + " " + r.path)).map(
          (r) => [r.method + " " + r.path, r.subrequests],
        ),
      ),
    ).toEqual({
      "GET /api/v3/user/agents":
        CALLER +
        Math.max(
          AgentsRest.BOUNDS.listOwnAgents,
          AgentsRest.BOUNDS.listOwnListing,
        ),
      "GET /api/v3/user/home/stops": CALLER + HomeRest.BOUNDS.homeStops,
      "GET /api/v3/user/home/needs": CALLER + HomeRest.BOUNDS.homeNeeds,
      "GET /api/v3/user/home/spend": CALLER + HomeRest.BOUNDS.homeSpend,
      "GET /api/v3/user/spend": CALLER + SpentRest.BOUNDS.spent,
      "GET /api/v3/user/home/statuses": CALLER + HomeRest.BOUNDS.homeStatuses,
      "DELETE /api/v3/user/agents/:login":
        CALLER + AgentsRest.BOUNDS.revokeOwnAgent,
      "PATCH /api/v3/user/agents/:login":
        CALLER + AgentsRest.BOUNDS.capOwnAgent,
      "POST /api/v3/user/agents/:login/restore":
        CALLER + AgentsRest.BOUNDS.restoreOwnAgent,
    });
  });

  it("codespaces: the caller's 2 and rest's codespaces BOUNDS", () => {
    const B = CodespacesRest.BOUNDS;
    const O = OwnCodespacesRest.OWN_BOUNDS;
    expect(
      Object.fromEntries(
        REST_ROUTES.filter((r) => codespacesRoute(r.path)).map((r) => [
          r.method + " " + r.path,
          r.subrequests,
        ]),
      ),
    ).toEqual({
      "GET /api/v3/user/codespaces": CALLER + B.listOwnCodespaces,
      "POST /api/v3/user/codespaces": CALLER + O.createOwnCodespace,
      "GET /api/v3/repos/:owner/:repo/codespaces": CALLER + B.listOwnCodespaces,
      "POST /api/v3/repos/:owner/:repo/codespaces":
        CALLER + O.createOwnCodespace,
      "DELETE /api/v3/user/codespaces/:codespace_name":
        CALLER + O.deleteOwnCodespace,
      "PATCH /api/v3/user/codespaces/:codespace_name":
        CALLER + O.changeOwnCodespace,
      "GET /api/v3/repos/:owner/:repo/codespaces/machines":
        CALLER + B.repoMachines,
      "GET /api/v3/repos/:owner/:repo/codespaces/devcontainers":
        CALLER + B.repoDevcontainers,
      // By the repository's id: its name first (1).
      "GET /api/v3/repositories/:id/codespaces/machines":
        CALLER + 1 + B.repoMachines,
      "GET /api/v3/repositories/:id/codespaces/devcontainers":
        CALLER + 1 + B.repoDevcontainers,
      "GET /api/v3/user/codespaces/:codespace_name":
        CALLER + Math.max(B.getOwnCodespace, O.getOwnCodespace),
      "POST /api/v3/user/codespaces/:codespace_name/start":
        CALLER + Math.max(B.actOnCodespace, O.actOnOwnCodespace),
      "POST /api/v3/user/codespaces/:codespace_name/stop":
        CALLER + Math.max(B.actOnCodespace, O.actOnOwnCodespace),
      "GET /api/v3/user/codespaces/:codespace_name/machines":
        CALLER + Math.max(B.codespaceMachines, O.getOwnCodespace),
    });
  });

  it("the caller's own Inbox: the caller's 2 and rest's push and watches BOUNDS", () => {
    expect(
      Object.fromEntries(
        REST_ROUTES.filter((r) => userInboxRoute(r.path)).map((r) => [
          r.method + " " + r.path,
          r.subrequests,
        ]),
      ),
    ).toEqual({
      "GET /api/v3/user/push": CALLER + Push.BOUNDS.pushInfo,
      "GET /api/v3/user/push/devices": CALLER + Push.BOUNDS.listDevices,
      "POST /api/v3/user/push/devices": CALLER + Push.BOUNDS.addDevice,
      "PATCH /api/v3/user/push/devices/:id": CALLER + Push.BOUNDS.updateDevice,
      "DELETE /api/v3/user/push/devices/:id": CALLER + Push.BOUNDS.removeDevice,
      "POST /api/v3/user/push/devices/:id/test":
        CALLER + Push.BOUNDS.testDevice,
      "GET /api/v3/user/mutes": CALLER + Watches.BOUNDS.listMutes,
      "GET /api/v3/user/subscriptions":
        CALLER + Watches.BOUNDS.listUserSubscriptions,
      "DELETE /api/v3/user/mutes": CALLER + Watches.BOUNDS.deleteMute,
      "GET /api/v3/user/watches": CALLER + Watches.BOUNDS.listWatches,
      "PUT /api/v3/user/marks/*thing": CALLER + Push.BOUNDS.mark,
    });
  });

  it("GitHub's org writes are the caller's 2 and org-v3's own BOUNDS", () => {
    for (const [method, route, , , bound] of ORG_V3)
      expect(boundOf(method, route), method + " " + route).toBe(CALLER + bound);
  });

  it("Projects' bounds are the caller's 2 and projects-ops' BOUNDS", () => {
    const B = ProjectsOps.BOUNDS;
    for (const r of REST_ROUTES.filter((x) => projectsRoute(x.path)))
      expect(r.subrequests, r.method + " " + r.path).toBe(
        CALLER +
          (r.method === "GET" && r.path.endsWith("/projectsV2")
            ? B.list
            : r.method === "POST" && r.path.endsWith("/items")
              ? B.addItem
              : r.path.startsWith("/api/v3/user/") ||
                  r.path.includes("/users/:user_id/")
                ? B.userDraft
                : r.path.endsWith("/views/:view_number/items")
                  ? B.viewItems
                  : r.method !== "DELETE" &&
                      /\/items(\/:item_id)?$/.test(r.path)
                    ? B.items
                    : B.one),
      );
  });

  it("REST's bounds are the caller's 2 and rest's own BOUNDS", () => {
    expect(
      Object.fromEntries(
        REST_ROUTES.filter(
          (r) =>
            !issuesRoute(r.path) &&
            !pullsRoute(r.path) &&
            !ciRoute(r.path) &&
            !releasesRoute(r.path) &&
            !deploymentsRoute(r.path) &&
            !hooksRoute(r.path) &&
            !importsRoute(r.path) &&
            !exportRoute(r.path) &&
            !ORG_V3_KEYS.has(r.method + " " + r.path) &&
            !userInboxRoute(r.path) &&
            !userAgentsRoute(r.method + " " + r.path) &&
            !codespacesRoute(r.path) &&
            !deletedRoute(r.path) &&
            !accountRoute(r.method + " " + r.path) &&
            !notificationsRoute(r.path) &&
            !projectsRoute(r.path),
        ).map((r) => [r.path, r.subrequests]),
      ),
    ).toEqual({
      "/api/v3": CALLER,
      "/api/v3/orgs/:org/audit-log": CALLER + OrgPeople.ROUTE_CALLS.auditLog,
      // The organization, the shared copy, and on a miss its Tenant, the names and keeping it; and a
      // stranger's NowLimiter, past the caller's.
      "/api/v3/orgs/:org/agents/now": CALLER + 6,
      "/api/v3/user": CALLER + Users.BOUNDS.getViewer,
      "/api/v3/user/plan": CALLER + Plans.BOUNDS.viewerPlan,
      "/api/v3/users/:username": CALLER + Users.BOUNDS.getUser,
      "/api/v3/user/:account_id": CALLER + Users.BOUNDS.getUserById,
      // auth's app at the person's account, the person from the directory (apps-ops.ts).
      "/api/v3/apps/:slug": CALLER + 2,
      "/api/v3/users/:agent/reach": CALLER + Reach.BOUNDS.getReach,
      "/api/v3/repos/:owner/:repo/collaborators/:username":
        CALLER + Collaborator.BOUNDS.getCollaborator,
      "/api/v3/repos/:owner/:repo/collaborators/:username/permission":
        CALLER + Collaborator.BOUNDS.getCollaboratorPermission,
      "/api/v3/repos/:owner/:repo/teams":
        CALLER + Collaborator.BOUNDS.getRepoTeams,
      // The path's last method, DELETE: it and PUT take one call more than GET.
      "/api/v3/repos/:owner/:repo/subscription":
        CALLER + Watches.BOUNDS.deleteRepoSubscription,
      "/api/v3/repos/:owner/:repo/subscribers":
        CALLER + Watches.BOUNDS.listSubscribers,
      "/api/v3/repos/:owner/:repo/overlaps":
        CALLER + Overlaps.BOUNDS.listOverlaps,
      // The repository by name, then RepoService's upload stream (images-ops.ts).
      "/api/v3/repos/:owner/:repo/images": CALLER + 2,
      "/api/v3/repos/:owner/:repo/generate": CALLER + Repos.BOUNDS.generateRepo,
      // The repository by name, then its object.
      "/api/v3/repos/:owner/:repo/images/:id": CALLER + 2,
      // The repository by name, then its object (mod-secrets-ops.ts).
      "/api/v3/repos/:owner/:repo/mods/try":
        CALLER + PushHooksRest.BOUNDS.tryMod,
      "/api/v3/repos/:owner/:repo/mods/secrets": CALLER + 2,
      "/api/v3/repos/:owner/:repo/mods/secrets/:secret_name": CALLER + 2,
      "/api/v3/repos/:owner/:repo/secret-scanning/push-protection-bypasses":
        CALLER + SecretScanning.BOUNDS.createPushProtectionBypass,
      "/api/v3/repos/:owner/:repo/watches": CALLER + Watches.BOUNDS.repoWatches,
      "/api/v3/repos/:owner/:repo/watches/:id":
        CALLER + Watches.BOUNDS.putRepoWatch,
      "/api/v3/orgs/:org/teams/:team_slug/repos/:owner/:repo":
        CALLER + Collaborator.BOUNDS.teamRepo,
      "/api/v3/users/:username/repos": CALLER + Users.BOUNDS.userRepos,
      "/api/v3/user/repos": CALLER + Users.BOUNDS.accountRepos,
      "/api/v3/user/orgs": CALLER + Orgs.BOUNDS.userOrgs,
      "/api/v3/orgs/:org": CALLER + Orgs.BOUNDS.getOrg,
      "/api/v3/orgs/:org/repos": CALLER + Orgs.BOUNDS.orgRepos,
      "/api/v3/orgs/:org/members": CALLER + Orgs.BOUNDS.orgMembers,
      "/api/v3/orgs/:org/public_members": CALLER + Orgs.BOUNDS.orgPublicMembers,
      "/api/v3/orgs/:org/public_members/:username":
        CALLER + Orgs.BOUNDS.orgPublicMember,
      "/api/v3/orgs/:org/teams": CALLER + Orgs.BOUNDS.orgTeams,
      "/api/v3/orgs/:org/members/:username": CALLER + Orgs.BOUNDS.orgMember,
      "/api/v3/orgs/:org/memberships/:username":
        CALLER + Orgs.BOUNDS.orgMembership,
      "/api/v3/orgs/:org/teams/:team_slug": CALLER + Orgs.BOUNDS.orgTeam,
      "/api/v3/orgs/:org/teams/:team_slug/members":
        CALLER + Orgs.BOUNDS.orgTeamMembers,
      "/api/v3/orgs/:org/teams/:team_slug/memberships/:username":
        CALLER + Orgs.BOUNDS.orgTeamMembership,
      "/api/v3/repos/:owner/:repo": CALLER + Repos.BOUNDS.getRepo,
      // By path, so the last method's: PUT's, past GET's getTopics.
      "/api/v3/repos/:owner/:repo/topics": CALLER + Repos.BOUNDS.replaceTopics,
      "/api/v3/repositories/:id": CALLER + Repos.BOUNDS.getRepoById,
      "/api/v3/licenses": CALLER,
      "/api/v3/licenses/:license": CALLER,
      "/api/v3/gitignore/templates": CALLER,
      "/api/v3/gitignore/templates/:name": CALLER,
      "/api/v3/meta": CALLER,
      "/api/v3/rate_limit": CALLER,
      "/api/v3/search/code": CALLER + Search.BOUNDS.searchCode,
      "/api/v3/search/commits": CALLER + Search.BOUNDS.searchCommits,
      "/api/v3/search/issues": CALLER + Search.BOUNDS.searchIssues,
      "/api/v3/search/repositories": CALLER + Search.BOUNDS.searchRepositories,
      "/api/v3/search/wikis": CALLER + Search.BOUNDS.searchWikis,
      // The path's last method, POST: the directory, then the Repo.
      "/api/v3/search/index/:owner/:repo": CALLER + 2,
      // A path's last method, as the table has them: the list's is POST, and each other's DELETE.
      "/api/accounts/:login/keys": CALLER + 5,
      "/api/accounts/:login/keys/asks": CALLER + 2,
      "/api/accounts/:login/keys/asks/:id": CALLER + 2,
      "/api/keys/asks": CALLER + 2,
      "/api/accounts/:login/keys/:name": CALLER + 2,
      "/api/accounts/:login/keys/:name/uses": CALLER + 3,
      "/api/accounts/:login/keys/:name/agents/:agent": CALLER + 3,
      "/api/accounts/:login/keys/:name/repositories/:repo": CALLER + 3,
      "/api/keys/:name/agents/:agent": CALLER + 2,
      "/api/repos/:owner/:repo/keys/:name": CALLER + 2,
      "/api/repos/:owner/:repo/keys/:name/uses": CALLER + 2,
      "/api/repos/:owner/:repo/keys/asks": CALLER + 2,
      "/api/repos/:owner/:repo/keys/asks/:id": CALLER + 2,
      "/api/repos/:owner/:repo/keys/:name/agents/:login": CALLER + 3,
      "/api/repos/:owner/:repo/keys/:name/workflows": CALLER + 2,
      "/api/repos/:owner/:repo/keys/:name/mirror": CALLER + 2,
      "/api/repos/:owner/:repo/github-import": CALLER + 2,
      "/api/repos/:owner/:repo/mirror": CALLER + 2,
      "/api/repos/:owner/:repo/mirror/push": CALLER + 2,
    });
    const P = "/api/v3/repos/:owner/:repo";
    expect(
      Object.fromEntries(
        REST_ROUTES.filter((r) => pullsRoute(r.path)).map((r) => [
          r.method + " " + r.path.slice(P.length),
          r.subrequests,
        ]),
      ),
    ).toEqual({
      "POST /pulls": CALLER + Pulls.BOUNDS.createPull,
      "GET /pulls": CALLER + Pulls.BOUNDS.listPulls,
      "GET /pulls/:number": CALLER + Pulls.BOUNDS.getPull,
      "GET /commits/:commit_sha/pulls": CALLER + Pulls.BOUNDS.listCommitPulls,
      "PATCH /pulls/:number": CALLER + Pulls.BOUNDS.editPull,
      "PUT /pulls/:number/merge": CALLER + Pulls.BOUNDS.mergePull,
      "PUT /pulls/:number/update-branch": CALLER + Pulls.BOUNDS.updateBranch,
      "POST /pulls/:number/reviews": CALLER + Pulls.BOUNDS.createReview,
      "GET /pulls/:number/reviews": CALLER + Pulls.BOUNDS.listReviews,
      "GET /pulls/:number/comments": CALLER + Pulls.BOUNDS.listReviewComments,
      "POST /pulls/:number/comments": CALLER + Pulls.BOUNDS.createReviewComment,
      "POST /pulls/:number/comments/:comment_id/replies":
        CALLER + Pulls.BOUNDS.createReply,
      "PUT /pulls/:number/queue": CALLER + Pulls.BOUNDS.enqueuePull,
      "DELETE /pulls/:number/queue": CALLER + Pulls.BOUNDS.dequeuePull,
      "GET /pulls/comments": CALLER + Pulls.BOUNDS.listRepoReviewComments,
      "GET /pulls/comments/:comment_id": CALLER + Pulls.BOUNDS.getReviewComment,
      "GET /pulls/:number/merge": CALLER + Pulls.BOUNDS.isMerged,
      "GET /pulls/:number/requested_reviewers":
        CALLER + Pulls.BOUNDS.requestedReviewers,
      "POST /pulls/:number/requested_reviewers":
        CALLER + Pulls.BOUNDS.requestReviewers,
      "DELETE /pulls/:number/requested_reviewers":
        CALLER + Pulls.BOUNDS.requestReviewers,
      "GET /pulls/:number/reviews/:review_id": CALLER + Pulls.BOUNDS.getReview,
      "GET /pulls/:number/reviews/:review_id/comments":
        CALLER + Pulls.BOUNDS.listReviewCommentsOf,
      "GET /pulls/:number/threads/:thread_id": CALLER + Pulls.BOUNDS.getThread,
      "POST /pulls/:number/reviews/:review_id/events":
        CALLER + Reviews.BOUNDS.submitReview,
      "PUT /pulls/:number/reviews/:review_id":
        CALLER + Reviews.BOUNDS.editReview,
      "DELETE /pulls/:number/reviews/:review_id":
        CALLER + Reviews.BOUNDS.discardReview,
      "PUT /pulls/:number/reviews/:review_id/dismissals":
        CALLER + Reviews.BOUNDS.dismissReview,
      "POST /pulls/:number/reviews/:review_id/comments":
        CALLER + Reviews.BOUNDS.addReviewComment,
      "PATCH /pulls/comments/:comment_id":
        CALLER + Reviews.BOUNDS.editReviewComment,
      "DELETE /pulls/comments/:comment_id":
        CALLER + Reviews.BOUNDS.deleteReviewComment,
      "GET /pulls/comments/:comment_id/reactions":
        CALLER + Reviews.BOUNDS.listCommentReactions,
      "POST /pulls/comments/:comment_id/reactions":
        CALLER + Reviews.BOUNDS.createCommentReaction,
      "DELETE /pulls/comments/:comment_id/reactions/:reaction_id":
        CALLER + Reviews.BOUNDS.deleteCommentReaction,
      "GET /pulls/:number/threads": CALLER + Reviews.BOUNDS.listThreads,
      "PUT /pulls/:number/threads/:thread_id/resolution":
        CALLER + Reviews.BOUNDS.setResolution,
      "DELETE /pulls/:number/threads/:thread_id/resolution":
        CALLER + Reviews.BOUNDS.setResolution,
      "POST /pulls/:number/suggestions":
        CALLER + Reviews.BOUNDS.applySuggestions,
      "PUT /pulls/:number/auto-merge": CALLER + Reviews.BOUNDS.setAutoMerge,
      "DELETE /pulls/:number/auto-merge":
        CALLER + Reviews.BOUNDS.clearAutoMerge,
      "GET /pulls/:number/files": CALLER + Commits.BOUNDS.listPullFiles,
      "GET /pulls/:number/commits": CALLER + Commits.BOUNDS.listPullCommits,
      "GET /merge-queue": CALLER + Pulls.BOUNDS.mergeQueue,
    });
    expect(
      Object.fromEntries(
        REST_ROUTES.filter((r) => ciRoute(r.path)).map((r) => [
          r.method + " " + r.path.slice(P.length),
          r.subrequests,
        ]),
      ),
    ).toEqual({
      "GET /actions/jobs/:job_id/logs": CALLER + 4,
      "GET /actions/jobs/:job_id/summary": CALLER + 2,
      "GET /actions/jobs/:job_id": CALLER + Ci.BOUNDS.getJob,
      "GET /actions/workflows": CALLER + Actions.BOUNDS.listWorkflows,
      "GET /actions/workflows/:workflow_id":
        CALLER + Actions.BOUNDS.getWorkflow,
      "GET /actions/workflows/:workflow_id/runs":
        CALLER + Actions.BOUNDS.listRuns,
      "GET /actions/runs": CALLER + Actions.BOUNDS.listRuns,
      "GET /actions/runs/:run_id": CALLER + Actions.BOUNDS.getRun,
      "DELETE /actions/runs/:run_id": CALLER + Actions.BOUNDS.deleteRun,
      "GET /actions/runs/:run_id/jobs": CALLER + Actions.BOUNDS.listRunJobs,
      "GET /actions/runs/:run_id/attempts/:attempt_number/jobs":
        CALLER + Actions.BOUNDS.listRunJobs,
      "POST /actions/runs/:run_id/rerun": CALLER + Actions.BOUNDS.rerunRun,
      "POST /actions/runs/:run_id/rerun-failed-jobs":
        CALLER + Actions.BOUNDS.rerunRun,
      "POST /actions/runs/:run_id/cancel": CALLER + Actions.BOUNDS.cancelRun,
      "POST /actions/runs/:run_id/approve": CALLER + Actions.BOUNDS.approveRun,
      "GET /actions/runs/:run_id/pending_deployments":
        CALLER + Deployments.BOUNDS.pendingDeployments,
      "POST /actions/runs/:run_id/pending_deployments":
        CALLER + Deployments.BOUNDS.reviewDeployments,
      "GET /actions/runs/:run_id/approvals":
        CALLER + Deployments.BOUNDS.approvals,
      "POST /actions/jobs/:job_id/rerun": CALLER + Actions.BOUNDS.rerunJob,
      "GET /check-suites/:check_suite_id": CALLER + Ci.BOUNDS.getCheckSuite,
      "GET /check-runs/:check_run_id": CALLER + Ci.BOUNDS.getCheckRun,
      "PATCH /check-runs/:check_run_id": CALLER + Ci.BOUNDS.updateCheckRun,
      "GET /check-suites/:check_suite_id/check-runs":
        CALLER + Ci.BOUNDS.listSuiteCheckRuns,
      "GET /commits/:ref/check-annotations":
        CALLER + Ci.BOUNDS.listCommitAnnotations,
      "GET /commits/:ref/status": CALLER + Ci.BOUNDS.getCombinedStatus,
      "GET /commits/:ref/statuses": CALLER + Ci.BOUNDS.listCommitStatuses,
      "GET /commits/:ref/rollup": CALLER + Ci.BOUNDS.getRollup,
      "GET /actions/commit-states": CALLER + Ci.BOUNDS.commitStates,
      "GET /commits/:ref/check-suites":
        CALLER + Ci.BOUNDS.listCommitCheckSuites,
      "GET /actions/jobs/:job_id/logs/live": CALLER + Ci.BOUNDS.getJobLogsLive,
      "GET /actions/runs/:run_id/logs": CALLER + 2,
      "GET /actions/runs/:run_id/attempts/:attempt_number/logs": CALLER + 2,
      "GET /actions/permissions/access": CALLER + 2,
      "PUT /actions/permissions/access": CALLER + 2,
      "GET /actions/permissions/artifact-and-log-retention": CALLER + 2,
      "GET /actions/caches": CALLER + 2,
      "DELETE /actions/caches": CALLER + 2,
      "DELETE /actions/caches/:cache_id": CALLER + 2,
      "GET /actions/cache/usage": CALLER + 2,
      "GET /actions/cache/usage-policy": CALLER + 2,
      "PATCH /actions/cache/usage-policy": CALLER + 2,
      "GET /actions/secrets": CALLER + 2,
      "GET /actions/organization-secrets": CALLER + 2,
      "GET /actions/secrets/public-key": CALLER + 2,
      "GET /actions/secrets/:secret_name": CALLER + 2,
      "PUT /actions/secrets/:secret_name": CALLER + 2,
      "DELETE /actions/secrets/:secret_name": CALLER + 2,
      "GET /actions/variables": CALLER + 2,
      "POST /actions/variables": CALLER + 2,
      "GET /actions/variables/:name": CALLER + 2,
      "PATCH /actions/variables/:name": CALLER + 2,
      "DELETE /actions/variables/:name": CALLER + 2,
      "GET /actions/artifacts": CALLER + Ci.BOUNDS.listArtifacts,
      "GET /actions/runs/:run_id/artifacts": CALLER + Ci.BOUNDS.listArtifacts,
      "GET /actions/artifacts/:artifact_id": CALLER + Ci.BOUNDS.getArtifact,
      "DELETE /actions/artifacts/:artifact_id":
        CALLER + Ci.BOUNDS.deleteArtifact,
      "GET /actions/artifacts/:artifact_id/:archive_format": CALLER + 2,
      "PUT /actions/permissions/artifact-and-log-retention": CALLER + 2,
      "POST /actions/workflows/:workflow_id/dispatches": CALLER + 2,
      "PUT /actions/workflows/:workflow_id/enable": CALLER + 2,
      "PUT /actions/workflows/:workflow_id/disable": CALLER + 2,
      "GET /commits/:ref/check-runs": CALLER + Ci.BOUNDS.listCheckRuns,
      "POST /check-runs": CALLER + Ci.BOUNDS.createCheckRun,
      "GET /check-runs/:check_run_id/annotations":
        CALLER + Ci.BOUNDS.listCheckRunAnnotations,
      "POST /statuses/:sha": CALLER + Ci.BOUNDS.createStatus,
      "PUT /branches/:branch/protection":
        CALLER + Protection.BOUNDS.putProtection,
      "GET /branches/:branch/protection":
        CALLER + Protection.BOUNDS.getProtection,
      "DELETE /branches/:branch/protection":
        CALLER + Protection.BOUNDS.deleteProtection,
      "GET /branches": CALLER + Branches.BOUNDS.listBranches,
      "GET /branches/*branch": CALLER + Branches.BOUNDS.getBranch,
      "GET /rules/branches/*branch": CALLER + Branches.BOUNDS.branchRules,
      "GET /rulesets": CALLER + Branches.BOUNDS.listRulesets,
      "GET /rulesets/:ruleset_id": CALLER + Branches.BOUNDS.getRuleset,
      "POST /rulesets": CALLER + Branches.BOUNDS.createRuleset,
      "PUT /rulesets/:ruleset_id": CALLER + Branches.BOUNDS.updateRuleset,
      "DELETE /rulesets/:ruleset_id": CALLER + Branches.BOUNDS.deleteRuleset,
    });
    for (const whose of [P, "/api/v3/orgs/:org"])
      expect(
        Object.fromEntries(
          REST_ROUTES.filter(
            (r) => hooksRoute(r.path) && r.path.startsWith(whose),
          ).map((r) => [
            r.method + " " + r.path.slice(whose.length),
            r.subrequests,
          ]),
        ),
      ).toEqual({
        "GET /hooks": CALLER + Webhooks.BOUNDS.listHooks,
        "POST /hooks": CALLER + Webhooks.BOUNDS.createHook,
        "GET /hooks/:hook_id": CALLER + Webhooks.BOUNDS.getHook,
        "PATCH /hooks/:hook_id": CALLER + Webhooks.BOUNDS.updateHook,
        "DELETE /hooks/:hook_id": CALLER + Webhooks.BOUNDS.deleteHook,
        "GET /hooks/:hook_id/config": CALLER + Webhooks.BOUNDS.getHookConfig,
        "PATCH /hooks/:hook_id/config":
          CALLER + Webhooks.BOUNDS.updateHookConfig,
        "POST /hooks/:hook_id/pings": CALLER + Webhooks.BOUNDS.pingHook,
        "GET /hooks/:hook_id/deliveries":
          CALLER + Webhooks.BOUNDS.listDeliveries,
        "GET /hooks/:hook_id/deliveries/:delivery_id":
          CALLER + Webhooks.BOUNDS.getDelivery,
        "POST /hooks/:hook_id/deliveries/:delivery_id/attempts":
          CALLER + Webhooks.BOUNDS.redeliver,
      });
    expect(
      Object.fromEntries(
        REST_ROUTES.filter((r) => releasesRoute(r.path)).map((r) => [
          r.method + " " + r.path.slice(P.length),
          r.subrequests,
        ]),
      ),
    ).toEqual({
      "GET /releases": CALLER + Releases.BOUNDS.listReleases,
      "POST /releases": CALLER + Releases.BOUNDS.createRelease,
      "POST /releases/generate-notes":
        CALLER + ReleaseNotes.BOUNDS.generateNotes,
      "GET /releases/latest": CALLER + Releases.BOUNDS.getRelease,
      "GET /releases/tags/:tag": CALLER + Releases.BOUNDS.getRelease,
      "GET /releases/:release_id": CALLER + Releases.BOUNDS.getRelease,
      "PATCH /releases/:release_id": CALLER + Releases.BOUNDS.updateRelease,
      "DELETE /releases/:release_id": CALLER + Releases.BOUNDS.deleteRelease,
      "GET /releases/:release_id/assets": CALLER + Releases.BOUNDS.listAssets,
      "POST /releases/:release_id/assets": CALLER + Releases.BOUNDS.uploadAsset,
      "POST /releases/:release_id/assets/uploads":
        CALLER + Releases.BOUNDS.beginAssetUpload,
      "PUT /releases/assets/:asset_id/parts/:n":
        CALLER + Releases.BOUNDS.uploadAssetPart,
      "POST /releases/assets/:asset_id/complete":
        CALLER + Releases.BOUNDS.completeAssetUpload,
      "GET /releases/assets/:asset_id": CALLER + Releases.BOUNDS.getAsset,
      "PATCH /releases/assets/:asset_id": CALLER + Releases.BOUNDS.updateAsset,
      "DELETE /releases/assets/:asset_id": CALLER + Releases.BOUNDS.deleteAsset,
    });
    expect(
      Object.fromEntries(
        REST_ROUTES.filter((r) => deploymentsRoute(r.path)).map((r) => [
          r.method + " " + r.path.replace(P, ""),
          r.subrequests,
        ]),
      ),
    ).toEqual({
      "GET /deployments": CALLER + Deployments.BOUNDS.listDeployments,
      "POST /deployments": CALLER + Deployments.BOUNDS.createDeployment,
      "GET /deployments/:deployment_id":
        CALLER + Deployments.BOUNDS.getDeployment,
      "DELETE /deployments/:deployment_id":
        CALLER + Deployments.BOUNDS.deleteDeployment,
      "GET /deployments/:deployment_id/statuses":
        CALLER + Deployments.BOUNDS.listStatuses,
      "POST /deployments/:deployment_id/statuses":
        CALLER + Deployments.BOUNDS.createStatus,
      "GET /deployments/:deployment_id/statuses/:status_id":
        CALLER + Deployments.BOUNDS.getStatus,
      "GET /environments": CALLER + Deployments.BOUNDS.listEnvironments,
      "GET /environments/:environment_name":
        CALLER + Deployments.BOUNDS.getEnvironment,
      "PUT /environments/:environment_name":
        CALLER + Deployments.BOUNDS.putEnvironment,
      "DELETE /environments/:environment_name":
        CALLER + Deployments.BOUNDS.deleteEnvironment,
      "GET /environments/:environment_name/deployment-branch-policies":
        CALLER + Deployments.BOUNDS.refPolicies,
      "POST /environments/:environment_name/deployment-branch-policies":
        CALLER + Deployments.BOUNDS.refPolicies,
      "GET /environments/:environment_name/deployment-branch-policies/:branch_policy_id":
        CALLER + Deployments.BOUNDS.refPolicies,
      "PUT /environments/:environment_name/deployment-branch-policies/:branch_policy_id":
        CALLER + Deployments.BOUNDS.refPolicies,
      "DELETE /environments/:environment_name/deployment-branch-policies/:branch_policy_id":
        CALLER + Deployments.BOUNDS.refPolicies,
      "GET /environments/:environment_name/secrets": CALLER + 2,
      "GET /environments/:environment_name/secrets/public-key": CALLER + 2,
      "GET /environments/:environment_name/secrets/:secret_name": CALLER + 2,
      "PUT /environments/:environment_name/secrets/:secret_name": CALLER + 2,
      "DELETE /environments/:environment_name/secrets/:secret_name": CALLER + 2,
      "GET /environments/:environment_name/variables": CALLER + 2,
      "POST /environments/:environment_name/variables": CALLER + 2,
      "GET /environments/:environment_name/variables/:name": CALLER + 2,
      "PATCH /environments/:environment_name/variables/:name": CALLER + 2,
      "DELETE /environments/:environment_name/variables/:name": CALLER + 2,
      // The same five by the repository's id.
      "GET /api/v3/repositories/:id/environments/:environment_name/variables":
        CALLER + 2,
      "POST /api/v3/repositories/:id/environments/:environment_name/variables":
        CALLER + 2,
      "GET /api/v3/repositories/:id/environments/:environment_name/variables/:name":
        CALLER + 2,
      "PATCH /api/v3/repositories/:id/environments/:environment_name/variables/:name":
        CALLER + 2,
      "DELETE /api/v3/repositories/:id/environments/:environment_name/variables/:name":
        CALLER + 2,
    });
    expect(
      Object.fromEntries(
        REST_ROUTES.filter((r) => accountRoute(r.method + " " + r.path)).map(
          (r) => [r.method + " " + r.path, r.subrequests],
        ),
      ),
    ).toEqual({
      "POST /api/v3/user/repos": CALLER + Repos.BOUNDS.createUserRepo,
      "POST /api/v3/orgs/:org/repos": CALLER + Repos.BOUNDS.createOrgRepo,
      "PATCH /api/v3/user": CALLER + Users.BOUNDS.updateViewer,
      "PUT /api/v3/users/:username/site_admin":
        CALLER + Users.BOUNDS.putSiteAdmin,
      "DELETE /api/v3/users/:username/site_admin":
        CALLER + Users.BOUNDS.putSiteAdmin,
      "PUT /api/v3/repos/:owner/:repo/collaborators/:username":
        CALLER + Collaborators.BOUNDS.putCollaborator,
      "DELETE /api/v3/repos/:owner/:repo/collaborators/:username":
        CALLER + Collaborators.BOUNDS.deleteCollaborator,
      "PATCH /api/v3/repos/:owner/:repo": CALLER + Repos.BOUNDS.editRepo,
      "DELETE /api/v3/repos/:owner/:repo": CALLER + Repos.BOUNDS.deleteRepo,
      "GET /api/v3/repos/:owner/:repo/collaborators":
        CALLER + Collaborators.BOUNDS.listCollaborators,
      "GET /api/v3/repos/:owner/:repo/activity":
        CALLER + Activity.BOUNDS.listActivity,
      "GET /api/v3/repos/:owner/:repo/events":
        CALLER + Events.BOUNDS.listRepoEvents,
      "GET /api/v3/users/:username/received_events":
        CALLER + Events.BOUNDS.listReceivedEvents,
      "GET /api/v3/users/:username/events":
        CALLER + Events.BOUNDS.listUserEvents,
      "GET /api/v3/users/:username/events/public":
        CALLER + Events.BOUNDS.listUserEvents,
      "POST /api/v3/repos/:owner/:repo/forks": CALLER + Forks.BOUNDS.createFork,
      "GET /api/v3/repos/:owner/:repo/forks": CALLER + Forks.BOUNDS.listForks,
      "POST /api/v3/repos/:owner/:repo/merge-upstream":
        CALLER + Forks.BOUNDS.mergeUpstream,
      "POST /api/v3/repos/:owner/:repo/transfer":
        CALLER + Repos.BOUNDS.transferRepo,
      "GET /api/v3/user/repository_invitations":
        CALLER + Invitations.BOUNDS.listReceivedInvitations,
      "PATCH /api/v3/user/repository_invitations/:invitation_id":
        CALLER + Invitations.BOUNDS.acceptReceivedInvitation,
      "DELETE /api/v3/user/repository_invitations/:invitation_id":
        CALLER + Invitations.BOUNDS.declineReceivedInvitation,
      "GET /api/v3/repos/:owner/:repo/archived-refs":
        CALLER + Archived.BOUNDS.archivedRefs,
      "GET /api/v3/repos/:owner/:repo/archived-refs/removed":
        CALLER + Archived.BOUNDS.archivedRemovals,
      "POST /api/v3/repos/:owner/:repo/archived-refs/removals":
        CALLER + Archived.BOUNDS.askRemoval,
      "GET /api/v3/repos/:owner/:repo/archived-refs/removals/:id":
        CALLER + Archived.BOUNDS.removalOf,
      "POST /api/v3/repos/:owner/:repo/archived-refs/removals/:id/confirm":
        CALLER + Archived.BOUNDS.confirmRemoval,
      "DELETE /api/v3/repos/:owner/:repo/archived-refs":
        CALLER + Archived.BOUNDS.removeArchived,
      "POST /api/v3/repos/:owner/:repo/archived-refs/restore":
        CALLER + Archived.BOUNDS.restoreArchived,
      "DELETE /api/v3/repos/:owner/:repo/lfs/files/:oid":
        CALLER + Archived.BOUNDS.removeLfsFile,
      "DELETE /api/v3/repos/:owner/:repo/git/refs/*ref":
        CALLER + Archived.BOUNDS.deleteGitRef,
      "POST /api/v3/repos/:owner/:repo/provenance/sessions":
        CALLER + ProvenanceRest.BOUNDS.attachSessions,
      "GET /api/v3/repos/:owner/:repo/commits/:ref":
        CALLER + CommitsRest.BOUNDS.getCommit,
      "GET /api/v3/repos/:owner/:repo/provenance/:ref":
        CALLER + CommitsRest.BOUNDS.getProvenance,
      "GET /api/v3/repos/:owner/:repo/push-hooks":
        CALLER + PushHooksRest.BOUNDS.listPushHooks,
      "GET /api/v3/repos/:owner/:repo/commits":
        CALLER + CommitsRest.BOUNDS.listCommits,
      "GET /api/v3/repos/:owner/:repo/compare/*basehead":
        CALLER + CommitsRest.BOUNDS.compareCommits,
      "GET /api/v3/repos/:owner/:repo/blame/*path":
        CALLER + Code.BOUNDS.getBlame,
      "GET /api/v3/repos/:owner/:repo/tarball/*ref":
        CALLER + Code.BOUNDS.getArchive,
      "GET /api/v3/repos/:owner/:repo/zipball/*ref":
        CALLER + Code.BOUNDS.getArchive,
      "GET /api/v3/repos/:owner/:repo/contents/*path":
        CALLER + Code.BOUNDS.getContents,
      "GET /api/v3/repos/:owner/:repo/readme": CALLER + Code.BOUNDS.getReadme,
      "GET /api/v3/repos/:owner/:repo/readme/*dir":
        CALLER + Code.BOUNDS.getReadme,
      "GET /api/v3/repos/:owner/:repo/git/trees/:sha":
        CALLER + Code.BOUNDS.getGitTree,
      "GET /api/v3/repos/:owner/:repo/git/blobs/:sha":
        CALLER + Code.BOUNDS.getGitBlob,
      "GET /api/v3/repos/:owner/:repo/tags": CALLER + Tags.BOUNDS.listTags,
      "GET /api/v3/repos/:owner/:repo/git/refs":
        CALLER + Tags.BOUNDS.getGitRefs,
      "GET /api/v3/repos/:owner/:repo/git/refs/*ref":
        CALLER + Tags.BOUNDS.getGitRefs,
      "GET /api/v3/repos/:owner/:repo/git/matching-refs/*ref":
        CALLER + Tags.BOUNDS.getGitRefs,
      "GET /api/v3/repos/:owner/:repo/git/ref/*ref":
        CALLER + Tags.BOUNDS.getGitRefs,
      "GET /api/v3/repos/:owner/:repo/git/commits/:sha":
        CALLER + GitObjects.BOUNDS.getGitCommit,
      "POST /api/v3/repos/:owner/:repo/git/refs":
        CALLER + GitObjects.BOUNDS.postRef,
      "PATCH /api/v3/repos/:owner/:repo/git/refs/*ref":
        CALLER + GitObjects.BOUNDS.patchRef,
      "POST /api/v3/repos/:owner/:repo/git/blobs":
        CALLER + GitObjects.BOUNDS.postBlob,
      "POST /api/v3/repos/:owner/:repo/git/trees":
        CALLER + GitObjects.BOUNDS.postTree,
      "POST /api/v3/repos/:owner/:repo/git/commits":
        CALLER + GitObjects.BOUNDS.postCommit,
      "POST /api/v3/repos/:owner/:repo/git/tags":
        CALLER + GitObjects.BOUNDS.postTag,
      "GET /api/v3/repos/:owner/:repo/git/tags/:sha":
        CALLER + Tags.BOUNDS.getGitTag,
      "POST /api/v3/repos/:owner/:repo/files":
        CALLER + Contents.BOUNDS.postFiles,
      "PUT /api/v3/repos/:owner/:repo/contents/*path":
        CALLER + Contents.BOUNDS.putContents,
      "DELETE /api/v3/repos/:owner/:repo/contents/*path":
        CALLER + Contents.BOUNDS.deleteContents,
    });
    expect(
      Object.fromEntries(
        REST_ROUTES.filter((r) => issuesRoute(r.path)).map((r) => [
          r.method + " " + r.path,
          r.subrequests,
        ]),
      ),
    ).toEqual({
      "POST /api/v3/repos/:owner/:repo/issues":
        CALLER + Issues.BOUNDS.createIssue,
      "GET /api/v3/repos/:owner/:repo/issues/:number":
        CALLER + Issues.BOUNDS.getIssue,
      "PATCH /api/v3/repos/:owner/:repo/issues/:number":
        CALLER + Issues.BOUNDS.editIssue,
      "GET /api/v3/repos/:owner/:repo/issues/:number/comments":
        CALLER + Issues.BOUNDS.listComments,
      "POST /api/v3/repos/:owner/:repo/issues/:number/comments":
        CALLER + Issues.BOUNDS.createComment,
      "POST /api/v3/repos/:owner/:repo/issues/:number/reactions":
        CALLER + Issues.BOUNDS.createReaction,
      "POST /api/v3/repos/:owner/:repo/issues/comments/:comment_id/reactions":
        CALLER + Issues.BOUNDS.createReaction,
      "POST /api/v3/repos/:owner/:repo/labels":
        CALLER + Issues.BOUNDS.createLabel,
      "POST /api/v3/repos/:owner/:repo/milestones":
        CALLER + Issues.BOUNDS.createMilestone,
      "GET /api/v3/repos/:owner/:repo/issues":
        CALLER + Issues.BOUNDS.listIssues,
      "GET /api/v3/repos/:owner/:repo/issues/comments":
        CALLER + Issues.BOUNDS.listRepoComments,
      "GET /api/v3/repos/:owner/:repo/issues/comments/:comment_id":
        CALLER + Issues.BOUNDS.getComment,
      "PATCH /api/v3/repos/:owner/:repo/issues/comments/:comment_id":
        CALLER + Issues.BOUNDS.editComment,
      "DELETE /api/v3/repos/:owner/:repo/issues/comments/:comment_id":
        CALLER + Issues.BOUNDS.deleteComment,
      "PUT /api/v3/repos/:owner/:repo/issues/comments/:comment_id/pin":
        CALLER + Issues.BOUNDS.pinComment,
      "DELETE /api/v3/repos/:owner/:repo/issues/comments/:comment_id/pin":
        CALLER + Issues.BOUNDS.unpinComment,
      "GET /api/v3/repos/:owner/:repo/issues/comments/:comment_id/reactions":
        CALLER + Issues.BOUNDS.listReactions,
      "DELETE /api/v3/repos/:owner/:repo/issues/comments/:comment_id/reactions/:reaction_id":
        CALLER + Issues.BOUNDS.deleteReaction,
      "GET /api/v3/repos/:owner/:repo/issues/:number/reactions":
        CALLER + Issues.BOUNDS.listReactions,
      "DELETE /api/v3/repos/:owner/:repo/issues/:number/reactions/:reaction_id":
        CALLER + Issues.BOUNDS.deleteReaction,
      "GET /api/v3/repos/:owner/:repo/issues/:number/labels":
        CALLER + Issues.BOUNDS.listIssueLabels,
      "POST /api/v3/repos/:owner/:repo/issues/:number/labels":
        CALLER + Issues.BOUNDS.setIssueLabels,
      "PUT /api/v3/repos/:owner/:repo/issues/:number/labels":
        CALLER + Issues.BOUNDS.setIssueLabels,
      "DELETE /api/v3/repos/:owner/:repo/issues/:number/labels":
        CALLER + Issues.BOUNDS.setIssueLabels,
      "DELETE /api/v3/repos/:owner/:repo/issues/:number/labels/:name":
        CALLER + Issues.BOUNDS.removeIssueLabel,
      "POST /api/v3/repos/:owner/:repo/issues/:number/assignees":
        CALLER + Issues.BOUNDS.assignIssue,
      "DELETE /api/v3/repos/:owner/:repo/issues/:number/assignees":
        CALLER + Issues.BOUNDS.assignIssue,
      "GET /api/v3/repos/:owner/:repo/issues/:number/sub_issues":
        CALLER + Issues.BOUNDS.listSubIssues,
      "POST /api/v3/repos/:owner/:repo/issues/:number/sub_issues":
        CALLER + Issues.BOUNDS.addSubIssue,
      "DELETE /api/v3/repos/:owner/:repo/issues/:number/sub_issue":
        CALLER + Issues.BOUNDS.removeSubIssue,
      "PATCH /api/v3/repos/:owner/:repo/issues/:number/sub_issues/priority":
        CALLER + Issues.BOUNDS.reprioritizeSubIssue,
      "GET /api/v3/repos/:owner/:repo/issues/:number/dependencies/blocked_by":
        CALLER + Issues.BOUNDS.listDependencies,
      "GET /api/v3/repos/:owner/:repo/issues/:number/dependencies/blocking":
        CALLER + Issues.BOUNDS.listDependencies,
      "POST /api/v3/repos/:owner/:repo/issues/:number/dependencies/blocked_by":
        CALLER + Issues.BOUNDS.addBlockedBy,
      "DELETE /api/v3/repos/:owner/:repo/issues/:number/dependencies/blocked_by/:issue_id":
        CALLER + Issues.BOUNDS.removeBlockedBy,
      "GET /api/v3/repos/:owner/:repo/issues/:number/parent":
        CALLER + Issues.BOUNDS.getParent,
      "PUT /api/v3/repos/:owner/:repo/issues/:number/lock":
        CALLER + Issues.BOUNDS.lockIssue,
      "DELETE /api/v3/repos/:owner/:repo/issues/:number/lock":
        CALLER + Issues.BOUNDS.lockIssue,
      "GET /api/v3/repos/:owner/:repo/issues/:number/events":
        CALLER + Issues.BOUNDS.listEvents,
      "GET /api/v3/repos/:owner/:repo/issues/:number/spend":
        CALLER + IssueSpendRest.BOUNDS.issueSpend,
      "GET /api/v3/repos/:owner/:repo/issues/:number/timeline":
        CALLER + Issues.BOUNDS.listTimeline,
      "GET /api/v3/repos/:owner/:repo/labels":
        CALLER + Issues.BOUNDS.listLabels,
      "GET /api/v3/repos/:owner/:repo/labels/:name":
        CALLER + Issues.BOUNDS.getLabel,
      "PATCH /api/v3/repos/:owner/:repo/labels/:name":
        CALLER + Issues.BOUNDS.editLabel,
      "DELETE /api/v3/repos/:owner/:repo/labels/:name":
        CALLER + Issues.BOUNDS.deleteLabel,
      "GET /api/v3/repos/:owner/:repo/milestones":
        CALLER + Issues.BOUNDS.listMilestones,
      "GET /api/v3/repos/:owner/:repo/milestones/:number":
        CALLER + Issues.BOUNDS.getMilestone,
      "PATCH /api/v3/repos/:owner/:repo/milestones/:number":
        CALLER + Issues.BOUNDS.editMilestone,
      "DELETE /api/v3/repos/:owner/:repo/milestones/:number":
        CALLER + Issues.BOUNDS.deleteMilestone,
      "GET /api/v3/repos/:owner/:repo/assignees":
        CALLER + Collaborators.BOUNDS.listCollaborators,
      "GET /api/v3/repos/:owner/:repo/assignees/:assignee":
        CALLER + Collaborator.BOUNDS.getAssignee,
    });
  });

  it("the bounds: agents 1, repos 4, log 2, sign-in links 4, the instance lists 5, kept expiry 6, a restored grant 7, a recovery 7, GraphQL 21, a start's secrets 52, api's most with its retries 54; then a pull request with its body rendered", () => {
    expect(
      Object.fromEntries(
        API_ROUTES.filter((r) => !r.path.startsWith("/api/v3/")).map((r) => [
          r.method + " " + r.path,
          r.subrequests,
        ]),
      ),
    ).toEqual({
      "POST /acceptance/agents": 1,
      "GET /api/accounts/:login/keys": CALLER + 3,
      "POST /api/accounts/:login/keys": CALLER + 5,
      "GET /api/accounts/:login/keys/:name": CALLER + 3,
      "PUT /api/accounts/:login/keys/:name": CALLER + 3,
      "DELETE /api/accounts/:login/keys/:name": CALLER + 2,
      "GET /api/accounts/:login/keys/:name/uses": CALLER + 3,
      "PUT /api/accounts/:login/keys/:name/agents/:agent": CALLER + 4,
      "DELETE /api/accounts/:login/keys/:name/agents/:agent": CALLER + 3,
      "PUT /api/accounts/:login/keys/:name/repositories/:repo": CALLER + 4,
      "DELETE /api/accounts/:login/keys/:name/repositories/:repo": CALLER + 3,
      "GET /api/accounts/:login/keys/asks": CALLER + 2,
      "GET /api/repos/:owner/:repo/keys/asks/:id": CALLER + 2,
      "GET /api/accounts/:login/keys/asks/:id": CALLER + 3,
      "PUT /api/accounts/:login/keys/asks/:id": CALLER + 3,
      "DELETE /api/accounts/:login/keys/asks/:id": CALLER + 2,
      "POST /api/keys/asks": CALLER + 2,
      "PUT /api/keys/:name/agents/:agent": CALLER + 2,
      "DELETE /api/keys/:name/agents/:agent": CALLER + 2,
      "POST /acceptance/repos": 4,
      "GET /tunnels/:tunnel_id": TunnelsRest.BOUNDS.tunnelCall,
      "GET /tunnels/:tunnel_id/ports": 1,
      "POST /tunnels/:tunnel_id/ports": 1,
      "GET /tunnels/:tunnel_id/ports/:port": 1,
      "PUT /tunnels/:tunnel_id/ports/:port": 1,
      "DELETE /tunnels/:tunnel_id/ports/:port": 1,
      "GET /acceptance/repos/:name/log": 2,
      "GET /api/admin/repos": 4 + REQUEST_RETRIES,
      "POST /api/admin/repos": 5 + REQUEST_RETRIES,
      "GET /api/admin/agents": 4 + REQUEST_RETRIES,
      "GET /api/admin/export/accounts": 4 + REQUEST_RETRIES,
      "POST /api/admin/repos/:repo/kept/expire": 5 + REQUEST_RETRIES,
      "POST /api/admin/projects/:project_id/retell": CALLER + 2,
      "GET /api/admin/projects/:project_id/retell": CALLER + 2,
      "POST /api/admin/repos/:repo/retell": 5 + REQUEST_RETRIES,
      "GET /api/admin/repos/:repo/retell": 5 + REQUEST_RETRIES,
      "GET /api/admin/repos/:repo/reclaim": 5 + REQUEST_RETRIES,
      "POST /api/admin/repos/:repo/reclaim": 5 + REQUEST_RETRIES,
      "GET /api/admin/repos/:repo/check": 5 + REQUEST_RETRIES,
      "PUT /api/admin/repos/:repo/grants/:login": 6 + REQUEST_RETRIES,
      // An account's administration: the caller, the site-admin check, the directory and one call,
      // the places' PUT once for each number it sets.
      "GET /api/admin/accounts/:login/refused": 5 + REQUEST_RETRIES,
      "POST /api/admin/accounts/:login/refused/replay": 5 + REQUEST_RETRIES,
      "GET /api/admin/accounts/:login/caps": 5 + REQUEST_RETRIES,
      "PUT /api/admin/accounts/:login/caps": 5 + REQUEST_RETRIES,
      "GET /api/admin/accounts/:login/plan": 5 + REQUEST_RETRIES,
      "PUT /api/admin/accounts/:login/plan": 5 + REQUEST_RETRIES,
      "GET /api/admin/accounts/:login/places": 5 + REQUEST_RETRIES,
      "PUT /api/admin/accounts/:login/places": 6 + REQUEST_RETRIES,
      "GET /api/admin/accounts/:login/machines": 5 + REQUEST_RETRIES,
      "PUT /api/admin/accounts/:login/machines": 5 + REQUEST_RETRIES,
      "PATCH /api/admin/users/:login/rate_limit": 5 + REQUEST_RETRIES,
      "GET /api/admin/users/:login/notification-stats": 5 + REQUEST_RETRIES,
      "POST /api/admin/orgs": CALLER + AdminOrgs.ROUTE_CALLS.create,
      "GET /api/admin/orgs/:org/members":
        CALLER + AdminOrgs.ROUTE_CALLS.members,
      "GET /api/admin/orgs/:org/teams": CALLER + AdminOrgs.ROUTE_CALLS.teams,
      "GET /api/admin/orgs/:org/teams/:slug/members":
        CALLER + AdminOrgs.ROUTE_CALLS.teamMembers,
      "POST /api/admin/orgs/:org/teams":
        CALLER + AdminOrgs.ROUTE_CALLS.createTeam,
      "PUT /api/admin/orgs/:org/teams/:slug/members/:login":
        CALLER + AdminOrgs.ROUTE_CALLS.addTeamMember,
      "PUT /api/admin/orgs/:org/teams/:slug/repos/:repo":
        CALLER + AdminOrgs.ROUTE_CALLS.grantTeam,
      "PUT /api/admin/orgs/:org/members/:login":
        CALLER + AdminOrgs.ROUTE_CALLS.addMember,
      "POST /api/admin/accounts/:name/revoke": 5 + REQUEST_RETRIES,
      "GET /api/admin/accounts/:name/retell": 5 + REQUEST_RETRIES,
      "POST /api/admin/accounts/:name/retell": 5 + REQUEST_RETRIES,
      "GET /api/admin/orgs/without-owner":
        3 + REQUEST_RETRIES + AdminOwners.BOUNDS.settled,
      "GET /api/admin/accounts/:login/owns-alone":
        4 + REQUEST_RETRIES + AdminOwners.BOUNDS.settled,
      // The caller's, auth's site-admin, the directory, the Tenant.
      "PUT /api/admin/accounts/:name": 5 + REQUEST_RETRIES,
      "POST /api/admin/pitr": 14 + REQUEST_RETRIES,
      "GET /api/admin/instance": 4 + REQUEST_RETRIES,
      "POST /api/admin/signin/links": 3 + REQUEST_RETRIES,
      "DELETE /api/admin/signin/links/:login": 3 + REQUEST_RETRIES,
      "GET /api/admin/signin": 4 + REQUEST_RETRIES,
      "PUT /api/admin/signin": 3 + REQUEST_RETRIES,
      "POST /api/admin/signin/invites": 3 + REQUEST_RETRIES,
      "GET /api/instance": 2,
      "GET /api/v3": CALLER,
      "GET /api/me": CALLER + Me.BOUNDS.viewerMe,
      "PUT /api/admin/instance": 3 + REQUEST_RETRIES,
      "GET /api/events": CALLER + Events.BOUNDS.feed,
      "GET /api/admin/accounts/:name": 7 + REQUEST_RETRIES,
      "GET /api/repos/:owner/:repo/keys/:name": CALLER + 2,
      "PUT /api/repos/:owner/:repo/keys/:name": CALLER + 2,
      "DELETE /api/repos/:owner/:repo/keys/:name": CALLER + 2,
      "GET /api/repos/:owner/:repo/keys/:name/uses": CALLER + 2,
      "POST /api/repos/:owner/:repo/keys/asks": CALLER + 2,
      "GET /api/repos/:owner/:repo/keys/asks": CALLER + 2,
      "PUT /api/repos/:owner/:repo/keys/asks/:id": CALLER + 2,
      "DELETE /api/repos/:owner/:repo/keys/asks/:id": CALLER + 2,
      "PUT /api/repos/:owner/:repo/keys/:name/agents/:login": CALLER + 3,
      "DELETE /api/repos/:owner/:repo/keys/:name/agents/:login": CALLER + 3,
      "PUT /api/repos/:owner/:repo/keys/:name/workflows": CALLER + 2,
      "DELETE /api/repos/:owner/:repo/keys/:name/workflows": CALLER + 2,
      "PUT /api/repos/:owner/:repo/keys/:name/mirror": CALLER + 2,
      "DELETE /api/repos/:owner/:repo/keys/:name/mirror": CALLER + 2,
      "GET /api/repos/:owner/:repo/github-import": CALLER + 2,
      "POST /api/repos/:owner/:repo/github-import": CALLER + 2,
      "DELETE /api/repos/:owner/:repo/github-import": CALLER + 2,
      "GET /api/repos/:owner/:repo/mirror": CALLER + 2,
      "PUT /api/repos/:owner/:repo/mirror": CALLER + 2,
      "DELETE /api/repos/:owner/:repo/mirror": CALLER + 2,
      "POST /api/repos/:owner/:repo/mirror/push": CALLER + 2,
      "GET /api/runner": 4,
      "GET /api/runner/channel": 2,
      "POST /api/runner/ci/take": 2,
      "GET /api/runner/codespace": 3,
      "GET /api/runner/door/:id": 2,
      "POST /api/runner/claude": 14,
      "POST /api/runner/claude/used": 2,
      "POST /api/runner/claude-login": 3,
      "POST /api/runner/github-fetch": 1,
      "POST /api/runner/secrets": 52,
      "POST /api/runner/secrets/key": 6,
      "POST /api/runner/secrets/use": 22,
      "POST /api/runner/session-keys/use": 5,
      "PUT /api/runner/claude-login": 3,
      "POST /api/runner/claude-login/lease": 3,
      "DELETE /api/runner": 3,
      "DELETE /api/runner/claude-login/lease": 3,
      "POST /api/runner/jobs/take": 7,
      "POST /api/runner/join": 2,
      "POST /api/runner/join/answer": 2,
      "POST /api/runner/join/collect": 2,
      "POST /api/runner/jobs/:id/ack": 2,
      "POST /api/runner/sessions/:id/state": 2,
      "POST /api/runner/report": 2,
      "POST /api/runner/credential": 3,
      "POST /api/runner/keep/:id": 2,
      "POST /api/runner/devcontainer": 1,
      "POST /api/runner/ended": 2,
      "POST /api/runner/ran": 2,
      "POST /api/runner/unsaved": 2,
      "POST /api/runner/limited": 3,
      "POST /api/runner/next-version": 3,
      "POST /api/runner/keys/use": 2,
      "POST /api/runner/sessions/:id/token": 3,
      "PUT /api/runner/sessions/:id/transcript": 3,
      "PUT /api/runner/sessions/:id/transcript/pictures/:sha256": 3,
      "PUT /api/runner/sessions/:id/transcript/subagents/:call": 3,
      "PUT /api/runner/sessions/:id/apps": 3,
      "PUT /api/runner/sessions/:id/changes": 3,
      ...Object.fromEntries(
        [
          "POST ",
          "POST /log",
          "POST /log/parts/:seq",
          "PUT /summary",
          "POST /artifacts",
          "PUT /artifacts/:artifactId/parts/:n",
          "POST /artifacts/:artifactId/complete",
          "POST /artifacts/:artifactId/abort",
          "GET /runs/:runId/artifacts",
          "GET /artifacts/:artifactId/zip",
          "POST /caches/lookup",
          "POST /caches",
          "GET /caches/:cacheId",
          "PUT /caches/:cacheId/parts/:n",
          "POST /caches/:cacheId/complete",
          "POST /caches/:cacheId/abort",
        ].map((r) => {
          const [m = "", suffix = ""] = r.split(" ");
          return [m + " /api/runner/ci/jobs/:repoId/:jobId" + suffix, 1];
        }),
      ),
      "POST /api/graphql": 21,
      ...Object.fromEntries(
        ["/api/repos/:owner/:repo/imports"].flatMap((p) => [
          ["POST " + p, CALLER + 1],
          ["GET " + p + "/:id/parts/:n", CALLER + 1],
          ["PUT " + p + "/:id/parts/:n", CALLER + 1],
          ["POST " + p + "/:id/complete", CALLER + 1],
        ]),
      ),
      // Export: the caller, auth's site-admin (a site administrator's export goes on S(api, admin)),
      // then RepoService.
      ...Object.fromEntries(
        ["/api/repos/:owner/:repo/export"].flatMap((p) => [
          ["POST " + p, CALLER + 2],
          ["GET " + p + "/:id", CALLER + 2],
          ["DELETE " + p + "/:id", CALLER + 2],
          ["GET " + p + "/:id/tables/:table", CALLER + 2],
          // The names, and whose givers are of the agent's own tree (1).
          ["GET " + p + "/:id/collaborators", CALLER + 5],
          ["GET " + p + "/:id/teams", CALLER + 3],
          ["GET " + p + "/:id/shut-out", CALLER + 4],
          ["GET " + p + "/:id/invitations", CALLER + 4],
          ["GET " + p + "/:id/makers", CALLER + 4],
          ["GET " + p + "/:id/objects", CALLER + 2],
          ["GET " + p + "/:id/object", CALLER + 2],
        ]),
      ),
    });
    // GET /pulls/:number with Accept: …html+json: the merge gate's reads and one body's render.
    expect(CALLER_CALLS + Pulls.BOUNDS.getPull).toBeLessThan(
      GRAPHQL_SUBREQUESTS,
    );
    // An agent's start with no goal, which asks where it may write (githost#755).
    expect(apiMaxSubrequests()).toBe(52 + REQUEST_RETRIES);
  });
});
