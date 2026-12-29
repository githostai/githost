// Every route the repo Worker serves, by Domain: each Domain's table lives in its own
// `<domain>-routes.ts`, owned by its owner, and this file only gathers them. The most subrequests
// any one invocation makes, a route's, a consumer's batch or a Domain's alarm (ALARM_BUDGETS), is
// what `limits.subrequests` is set from, and the contract test holds it under
// the production limit.

import type { Consumer, ObjectRows, Route } from "@githost/lib/route-table";
import { FOUND_RETRIES, REQUEST_RETRIES } from "@githost/directory/d1";
import { TELL_STUCK_COST } from "@githost/directory/stuck";
import { CI_ROUTES, CI_SERVICE_ROUTES } from "./ci/ci-routes.ts";
import { CODE_OBJECT_ROUTES, CODE_SERVICE_ROUTES } from "./code/code-table.ts";
import {
  COMMITS_ROUTES,
  COMMITS_SERVICE_ROUTES,
} from "./commits/commits-routes.ts";
import { OBJECTS_ROUTES } from "./objects/objects-routes.ts";
import { EXPORT_OBJECT_ROUTES } from "./export/export-table.ts";
import { GIT_OBJECT_ROUTES, GIT_SERVICE_ROUTES } from "./git/git-table.ts";
import {
  IMPORTS_OBJECT_ROUTES,
  IMPORTS_SERVICE_ROUTES,
} from "./imports/imports-table.ts";
import { ISSUES_ROUTES } from "./issues/issues-routes.ts";
import { PROJECT_ITEMS_ROUTES } from "./project-items/project-items-routes.ts";
import { GOALS_ROUTES } from "./goals/goals-routes.ts";
import { SPEND_ROUTES } from "./spend/spend-routes.ts";
import { SAID_ROUTES } from "./said/said-routes.ts";
import { PROVENANCE_ROUTES } from "./provenance/provenance-routes.ts";
import {
  PUSH_HOOKS_CONSUMERS,
  PUSH_HOOKS_ROUTES,
} from "./pushhooks/pushhooks-routes.ts";
import { STARTS_ROUTES } from "./starts/starts-routes.ts";
import { FORKS_ROUTES, FORKS_SERVICE_ROUTES } from "./forks/forks-routes.ts";
import { TEMPLATES_ROUTES } from "./templates/templates-routes.ts";
import { WIKI_ROUTES } from "./wiki/wiki-routes.ts";
import { MERGE_ROUTES } from "./merge/merge-routes.ts";
import {
  CODESPACES_ROUTES,
  REPO_CODESPACES_ROUTES,
} from "./codespaces/codespaces-routes.ts";
import { CODESPACES_CLAUDE_ROUTES } from "./codespaces/codespaces-claude-routes.ts";
import { ORG_VARIABLES_ROUTES } from "./org-variables/org-variables-routes.ts";
import * as Keys from "./keys/keys.ts";
import { KEYS_ROUTES, REPO_KEYS_ROUTES } from "./keys/keys-routes.ts";
import {
  GITHUB_IMPORT_ROUTES,
  GITHUB_LOOK_ROUTES,
} from "./github-import/github-import-routes.ts";
import { MIRROR_ROUTES } from "./mirror/mirror-routes.ts";
import { SEARCH_ROUTES } from "./search/search-routes.ts";
import { NETWORK_ROUTES } from "./network/network-routes.ts";
import { PROJECTS_ROUTES } from "./projects/projects-routes.ts";
import { DEAD_CONSUMERS } from "./dead/dead-table.ts";
import { STUCK_CONSUMERS } from "./stuck/stuck-table.ts";
import { PACKS_CONSUMERS, PACKS_OBJECT_ROUTES } from "./packs/jobs-table.ts";
import { MERGE_QUEUE_ROUTES } from "./merge-queue/merge-queue-routes.ts";
import { PROTECTION_ROUTES } from "./protection/protection-routes.ts";
import { SECRET_SCANNING_ROUTES } from "./secret-scanning/secret-scanning-routes.ts";
import { PULLS_ROUTES } from "./pulls/pulls-routes.ts";
import {
  RELEASES_ROUTES,
  RELEASES_SERVICE_ROUTES,
} from "./releases/releases-routes.ts";
import { LFS_ROUTES, LFS_SERVICE_ROUTES } from "./lfs/lfs-routes.ts";
import {
  IMAGES_ROUTES,
  IMAGES_SERVICE_ROUTES,
} from "./images/images-routes.ts";
import { DEPLOYMENTS_ROUTES } from "./deployments/deployments-routes.ts";
import { READS_ROUTES } from "./reads/reads-routes.ts";
import { RANK_ROUTES } from "./rank/rank-routes.ts";
import { REPO_ROUTES, REPO_SERVICE_ROUTES } from "./repo/repo-routes.ts";
import { INBOX_ROUTES } from "./inbox/inbox-routes.ts";
import { RUNNER_QUEUE_ROUTES } from "./runner-queue/runner-queue-routes.ts";
import { TENANT_ROUTES } from "./tenant/tenant-routes.ts";
import { SUBSCRIPTIONS_ROUTES } from "./subscriptions/subscriptions-routes.ts";
import { WATCHES_ROUTES } from "./watches/watches-routes.ts";
import { OVERLAPS_ROUTES } from "./overlaps/overlaps-routes.ts";
import {
  WEBHOOKS_CONSUMERS,
  WEBHOOKS_ROUTES,
} from "./webhooks/webhooks-routes.ts";

/** Each Domain's object routes, by the class that serves them. */
const OBJECT_ROUTES: Readonly<Record<string, readonly Route[]>> = {
  RepoDomain: [
    ...REPO_ROUTES,
    ...ISSUES_ROUTES,
    ...PROJECT_ITEMS_ROUTES,
    ...GOALS_ROUTES,
    ...SPEND_ROUTES,
    ...PULLS_ROUTES,
    ...GIT_OBJECT_ROUTES,
    ...IMPORTS_OBJECT_ROUTES,
    ...EXPORT_OBJECT_ROUTES,
    ...CODE_OBJECT_ROUTES,
    ...MERGE_ROUTES,
    ...MERGE_QUEUE_ROUTES,
    ...SAID_ROUTES,
    ...STARTS_ROUTES,
    ...PROVENANCE_ROUTES,
    ...PUSH_HOOKS_ROUTES,
    ...CI_ROUTES,
    ...PACKS_OBJECT_ROUTES,
    ...PROTECTION_ROUTES,
    ...SECRET_SCANNING_ROUTES,
    ...COMMITS_ROUTES,
    ...OBJECTS_ROUTES,
    ...RELEASES_ROUTES,
    ...IMAGES_ROUTES,
    ...LFS_ROUTES,
    ...DEPLOYMENTS_ROUTES,
    ...WATCHES_ROUTES,
    ...SUBSCRIPTIONS_ROUTES,
    ...OVERLAPS_ROUTES,
    ...FORKS_ROUTES,
    ...TEMPLATES_ROUTES,
    ...WIKI_ROUTES,
    ...WEBHOOKS_ROUTES,
    ...REPO_KEYS_ROUTES,
    ...REPO_CODESPACES_ROUTES,
    ...MIRROR_ROUTES,
    ...GITHUB_IMPORT_ROUTES,
    ...SEARCH_ROUTES,
  ],
  TenantDomain: TENANT_ROUTES,
  InboxDomain: INBOX_ROUTES,
  RunnerQueueDomain: RUNNER_QUEUE_ROUTES,
  NetworkDomain: NETWORK_ROUTES,
  KeysDomain: [
    ...KEYS_ROUTES,
    ...CODESPACES_ROUTES,
    ...CODESPACES_CLAUDE_ROUTES,
    ...ORG_VARIABLES_ROUTES,
  ],
  ProjectDomain: PROJECTS_ROUTES,
};

/** The Worker's service-scope routes (no Domain entered). */
const SERVICE_ROUTES: readonly Route[] = [
  ...READS_ROUTES,
  ...RANK_ROUTES,
  ...REPO_SERVICE_ROUTES,
  ...RELEASES_SERVICE_ROUTES,
  ...IMAGES_SERVICE_ROUTES,
  ...LFS_SERVICE_ROUTES,
  ...COMMITS_SERVICE_ROUTES,
  ...GIT_SERVICE_ROUTES,
  ...IMPORTS_SERVICE_ROUTES,
  ...CODE_SERVICE_ROUTES,
  ...CI_SERVICE_ROUTES,
  ...FORKS_SERVICE_ROUTES,
  ...GITHUB_LOOK_ROUTES,
];

/**
 * Each Domain's alarm: its own invocation of the repo Worker, so it counts against the same limit as
 * a route. Its drain charges each message its type's declared cost and stops before one that no
 * longer fits (@githost/lib/queue-ops drainBudget), so an alarm makes at most its budget whatever
 * its queue holds; the rest waits for the next alarm. Each budget covers its Domain's costliest
 * message type (test/alarms.test.ts), or that message would never run.
 */
// Each message an alarm runs is its own unit of work, with its own directory Reads, so each that makes
// any call is also charged that Reads' one found() retry (FOUND_RETRIES, drainBudget's perMessage).
// Each budget is what its messages cost times (1 + FOUND_RETRIES), so an alarm runs as many messages
// as it did before the retry was charged, a message of cost 1 being the commonest.
// Each queue's alarm keeps one more, to tell the directory what's stuck once its drain is over.
const ALARM_BUDGETS = {
  /**
   * Its costliest message is the merge queue's landing, merge-queue/land (35): MergePath's prepare
   * for each of at most MAX_LAND_TOGETHER (5) entries landing together (merge-queue-ops.ts
   * LAND_SUBREQUESTS), none of it growing with the queue. Then merge/auto; the rest wait for the
   * next alarm.
   */
  RepoDomain: 35 * (1 + FOUND_RETRIES) + TELL_STUCK_COST,
  /**
   * reach/forget's page (4) or its views' deliveries (1 each), and a collaborator's change told (1).
   */
  TenantDomain: 5 * (1 + FOUND_RETRIES) + TELL_STUCK_COST,
  /**
   * One ask for its container (5, boot-actor.ts; it never holds two), and three of its other
   * messages (1 each or none), so what an ask leads to is sent by the same alarm.
   */
  RunnerQueueDomain: 8 + TELL_STUCK_COST,
  /** Settle 1, judge 1, and the push drain's 8 (src/inbox/inbox-domain.ts). */
  InboxDomain: 10 * (1 + FOUND_RETRIES) + TELL_STUCK_COST,
  /**
   * A page of its audit log's copies to the owner's Tenant (projects-audit.ts) 1, the people
   * auto-archive's filter names 1, the directory told what it may not have (projects-ops.ts relist) 1,
   * and the found() retry of the alarm's one Reads (it has no queue: the whole alarm is one
   * unit); and the directory told what's stuck (lib alarm-stuck.ts).
   */
  ProjectDomain: 3 + FOUND_RETRIES + TELL_STUCK_COST,
  /**
   * A page of its audit log's copies to the owner's Tenant (keys-audit.ts) 1, what a home hasn't heard of its
   * agents' keys (keys-homes.ts) 1, and how one ask ended (keys-asks-tell.ts): each person told, their home, who said
   * no, with found()'s retry, and the agent; and the directory told what's stuck (lib alarm-stuck.ts).
   */
  KeysDomain: 2 + Keys.MAX_LINES + 3 + FOUND_RETRIES + TELL_STUCK_COST,
} as const satisfies Readonly<Record<string, number>>;

/** The Beacon entrypoint's own invocation, on a miss: the directory's name lookup and RepoDomain's read. */
const BEACON_SUBREQUESTS = 2;

/** The queues the Worker consumes. */
const CONSUMERS: readonly Consumer[] = [
  ...PACKS_CONSUMERS,
  ...STUCK_CONSUMERS,
  ...WEBHOOKS_CONSUMERS,
  ...PUSH_HOOKS_CONSUMERS,
  ...DEAD_CONSUMERS,
];

/**
 * The hard cap on any one invocation's declared subrequests: 1% of Workers Paid's 10,000 (Cloudflare's
 * limits, 2026-02). What the gate catches is a count that grows: each route declares a fixed count,
 * with its bound stated beside it (git-table.ts: /git/receive's 31, held by git's 100 MB body to 20
 * parts), and a fixed count is fine at any size under this. It was 17, our own margin, never
 * Cloudflare's.
 */
const SUBREQUEST_CEILING = 100;

/**
 * The most subrequests any one repo invocation makes: what `limits.subrequests` is set from. Past
 * its route's own, a request's one Reads of the directory may add found()'s one primary retry, and one
 * late read asked again (d1.ts REQUEST_RETRIES). An alarm's budget counts its messages' retries already.
 */
function maxSubrequests(): number {
  return (
    REQUEST_RETRIES +
    Math.max(
      0,
      ...Object.values(OBJECT_ROUTES).flatMap((t) =>
        t.map((r) => r.subrequests),
      ),
      ...SERVICE_ROUTES.map((r) => r.subrequests),
      ...CONSUMERS.map((c) => c.maxBatchSize * c.subrequestsPerMessage),
      ...Object.values(ALARM_BUDGETS),
      BEACON_SUBREQUESTS,
    )
  );
}

/**
 * Each Domain class's own rows (route-table's ObjectRows): what every request pays before its route's
 * own `rows`, an alarm's rows outside its messages, and any other entry point's. A request pays the
 * schema's version row and the queue's look at what's due, both once a wake, and one row written when
 * it moves the alarm (setAlarm). tests/system/rows.test.ts holds each use to them.
 */
const OBJECT_ROWS: Readonly<Record<string, ObjectRows>> = {
  RepoDomain: {
    request: { read: 10, written: 1 },
    alarm: { read: 60, written: 14 },
  },
  TenantDomain: {
    request: { read: 10, written: 1 },
    alarm: { read: 60, written: 7 },
  },
  InboxDomain: {
    request: { read: 10, written: 1 },
    alarm: { read: 50, written: 7 },
    // A long-poll's socket closing (webSocketClose).
    other: { read: 40, written: 10 },
  },
  ProjectDomain: {
    // Its first request since it woke reads the fields, their options and kept iterations, and the
    // views whole, once (projects-sql.ts keptFields, Kept): 26 to 40 measured in the rows' worlds, and
    // bounded by MAX_FIELDS, MAX_OPTIONS, MAX_ITERATIONS_SAVED and MAX_VIEWS (rows.json, GET /).
    wake: { read: 40, written: 0 },
    request: { read: 10, written: 1 },
    // Auto-archive's pass, besides, for each item it archives (MAX_ARCHIVE_PASS at most): the item's
    // row and indexes, and its changes in the burn-up's tree (#483). 500 items of three changes each
    // measured 5,999 read and 11,605 written (projects-domain.test.ts, "archives in bulk").
    alarm: {
      read: 30,
      written: 6,
      // `most` is projects.ts MAX_ARCHIVE_PASS, which config can't import; the test holds them equal.
      each: { read: 13, written: 26, most: 500 },
    },
  },
  // Keys and codespace secrets: no queue, so a request pays the schema's row and, while whoever has the
  // repository is still to hear how many keys it has, that mark's (keys-count.ts). Its alarm sends an audit
  // entry's copy; the round doesn't reach it, so that number is a first guess to correct.
  KeysDomain: {
    request: { read: 2, written: 0 },
    alarm: { read: 20, written: 5 },
  },
  RunnerQueueDomain: {
    request: { read: 10, written: 1 },
    alarm: { read: 40, written: 5 },
  },
};

/**
 * The repository's routes that move a root, which a removal's hold has wait (packs/swap-hold.ts): those
 * that write, in the request, a table whose triggers log roots (migrations, *-roots-log.sql). Those that
 * only queue such a write aren't marked, since the queue waits too: every kept tip's expiry, auto-merge,
 * and what a fork tells its base. Nor are a removal's own, refused while one is under way. One missed
 * costs a swap refused and tried again, never a wrong one.
 */
const ROOT_MOVERS: readonly Route[] = (OBJECT_ROUTES.RepoDomain ?? []).filter(
  (r) => r.movesRoots === true,
);

export {
  ALARM_BUDGETS,
  BEACON_SUBREQUESTS,
  CONSUMERS,
  OBJECT_ROUTES,
  OBJECT_ROWS,
  ROOT_MOVERS,
  SERVICE_ROUTES,
  SUBREQUEST_CEILING,
  maxSubrequests,
};
