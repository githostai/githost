// The Tenant Domain's Durable Object (backend-domain): an owner's hub, `t<accountId>`. Its
// routes are tenant-routes.ts, and that table drives the edge.
//
// The edge, in order: read the claims once (addressed to this object); match the route in
// TENANT_ROUTES and check the claims against its `accepts`; a Tenant not constructed answers 404 to
// everything but `POST /` and `DELETE /`; dispatch by the row's aspect and path; errors become
// responses; an unread body is drained.
//
// Interleaving
// - await getAuthClaims (crypto.subtle.verify): not storage, so the input gate opens and other
//   requests may run. After it, initContext re-reads the entity row.
// - await requireFreshSeal: for an agent homed elsewhere, one read of its grant version at its
//   home. After it, initContext re-reads the entity.
// - await ReachOps.role: one read of an agent's grant version at its home Tenant, after every
//   local read; the answer is assembled from rows read before the await and the version after.
// - Every write runs in one transactionSync, so nothing interleaves inside a write.
import { failureLine } from "@githost/lib/failure-line";
import { DurableObject } from "cloudflare:workers";
import { FOUND_RETRIES } from "@githost/directory/read";
import { TELL_STUCK_COST, tellStuck } from "@githost/directory/stuck";
import { agentEnded } from "./reach/agent-standing.ts";
import type {
  AlarmInvocationInfo,
  DurableObjectState,
} from "@cloudflare/workers-types";
import { ALARM_BUDGETS } from "../routes.ts";
import type { Env } from "../cloudflare.ts";
import {
  checkGrantVersion,
  getAuthClaims,
  importIssuerKeys,
  type OpenedClaims,
} from "@githost/lib/claims";
import { isAgentSize } from "@githost/lib/agent-size";
import { HttpError } from "@githost/lib/http-error";
import { readReason } from "@githost/lib/reason";
import { MAX_MERGED_SKIP, skipParam } from "@githost/lib/page-skip";
import { toHttpErrorResponse } from "@githost/lib/http-error-response";
import { type Migration, Schema } from "@githost/lib/migrate";
import * as QueueOps from "@githost/lib/queue-ops";
import * as Queue from "@githost/lib/queue";
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import * as AuditActs from "./audit-acts.ts";
import * as AuditCopies from "./audit-copies.ts";
import * as RestoresOps from "./stepped-in/restores-ops.ts";
import * as AuditNames from "./audit-names.ts";
import * as AuditRead from "./audit-read.ts";
import * as QueueSql from "@githost/lib/queue-sql";
import {
  actingAgent,
  isService,
  matchRoute,
  requireAccepted,
} from "../route-guard.ts";
import * as DirectoryNarrow from "./directory/directory-narrow.ts";
import * as DirectoryOps from "./directory/directory-ops.ts";
import * as DirectorySql from "./directory/directory-sql.ts";
import { MAX_LIST_REPOS } from "./directory/directory.ts";
import * as FeedSql from "./feed/feed-sql.ts";
import * as IngestOps from "./ingest/ingest-ops.ts";
import * as FeedOps from "./feed/feed-ops.ts";
import * as Feed from "./feed/feed.ts";
import * as IngestSql from "./ingest/ingest-sql.ts";
import * as ReachAskersOps from "./reach/reach-askers-ops.ts";
import * as OwnersOps from "./reach/owners-ops.ts";
import * as OwnersSql from "./reach/owners-sql.ts";
import * as ReachKeysOps from "./reach/reach-keys-ops.ts";
import * as AccessSetOps from "./reach/access-set-ops.ts";
import * as ReachOps from "./reach/reach-ops.ts";
import type * as Reach from "./reach/reach.ts";
import * as ReachSql from "./reach/reach-sql.ts";
import {
  MAX_CHAIN,
  MAX_ROLES_ACCOUNTS,
  isRole,
  isTeamRole,
  type BulkAccessBody,
  type GrantPut,
  type InvitationAsk,
  type InvitationsAnswer,
  type MemberRole,
  type RepoTeamsAnswer,
  type TeamReposAnswer,
  type TeamNamedAnswer,
  type TeamsAnswer,
  type Role,
  type PeopleAnswer,
  type PeopleByRoleAnswer,
} from "./reach/reach.ts";
import * as RetentionSql from "./retention/retention-sql.ts";
import * as ReachLoginsOps from "./reach/reach-logins-ops.ts";
import { programCause, programPerson } from "../repo/program.ts";
import { parsePaths } from "../repo/paths.ts";
import { normalizePattern, validPattern } from "../repo/patterns.ts";
import * as ReviewsNarrow from "./reviews/reviews-narrow.ts";
import * as ReviewsOps from "./reviews/reviews-ops.ts";
import * as ReviewsSql from "./reviews/reviews-sql.ts";
import * as AskedForOps from "./asked-for/asked-for-ops.ts";
import * as AskedForSql from "./asked-for/asked-for-sql.ts";
import * as WikiTextQuery from "./wiki-text/wiki-text-query.ts";
import * as WikiTextSql from "./wiki-text/wiki-text-sql.ts";
import * as StatusAroundOps from "./status/status-around-ops.ts";
import * as StatusOps from "./status/status-ops.ts";
import * as StatusShownOps from "./status/status-shown-ops.ts";
import * as AgentTimeOps from "./agent-time/agent-time-ops.ts";
import * as AgentTimeSql from "./agent-time/agent-time-sql.ts";
import * as Listing from "./listing/listing.ts";
import * as ListingOps from "./listing/listing-ops.ts";
import * as LimitLiftedSql from "./limit-lifted/limit-lifted-sql.ts";
import * as ListingSql from "./listing/listing-sql.ts";
import * as RefusedReplayOps from "./ingest/refused-replay-ops.ts";
import * as RefusedReplaySql from "./ingest/refused-replay-sql.ts";
import * as DeletedIssuesSql from "./deleted-issues/deleted-issues-sql.ts";
import * as OutcomesSql from "./outcomes/outcomes-sql.ts";
import * as SpentOps from "./spent/spent-ops.ts";
import * as SpentSql from "./spent/spent-sql.ts";
import * as NeedsOps from "./needs/needs-ops.ts";
import * as NeedsSql from "./needs/needs-sql.ts";
import * as SpendOps from "./listing/spend-ops.ts";
import * as StartableOps from "./listing/startable-ops.ts";
import * as StatusSql from "./status/status-sql.ts";
import * as Status from "./status/status.ts";
import * as TenantAuth from "./tenant-auth.ts";
import {
  contract,
  deletedParam,
  idSegment,
  intParam,
  isIds,
  isInt,
  isIntOrNull,
  isObject,
  isStr,
  isStrs,
  limitParam,
  readObject,
  readOptionalObject,
  requiredIntParam,
  type Json,
} from "./tenant-parse.ts";
import * as Messages from "./tenant-messages.ts";
import { TENANT_ROUTES } from "./tenant-routes.ts";
import * as TenantSql from "./tenant-sql.ts";
import * as Tenant from "./tenant.ts";
import * as IssueTypes from "./issue-types/issue-types.ts";
import * as TenantProjectsOps from "./projects/tenant-projects-ops.ts";
import * as TenantProjectsToldOps from "./projects/tenant-projects-told-ops.ts";
import * as Projects from "../projects/projects.ts";
import * as BlocksOps from "./blocks/blocks-ops.ts";
import * as BlocksSql from "./blocks/blocks-sql.ts";
import * as BlocksTell from "./blocks/blocks-tell.ts";
import * as OrgGoneOps from "./org-gone-ops.ts";
import * as OrgStandsSql from "./org-stands/org-stands-sql.ts";
import { routeOrgHooks } from "./org-hooks/org-hooks-http.ts";
import * as WebhooksSql from "../webhooks/webhooks-sql.ts";
import * as IssueTypesOps from "./issue-types/issue-types-ops.ts";
import * as IssueTypesSql from "./issue-types/issue-types-sql.ts";
import * as Keys from "../keys/keys.ts";
import * as KeysParse from "../keys/keys-parse.ts";
import * as AccountKeys from "./account-keys/account-keys.ts";
import * as AccountAsksOps from "./account-keys/account-asks-ops.ts";
import * as NamesKeptOps from "./names-kept/names-kept-ops.ts";
import * as NamesKeptSql from "./names-kept/names-kept-sql.ts";
import * as AccountKeysOps from "./account-keys/account-keys-ops.ts";
import * as OrgCodespaces from "./org-codespaces/org-codespaces.ts";
import * as OrgCodespacesList from "./org-codespaces/org-codespaces-list.ts";
import * as OrgCodespacesListOps from "./org-codespaces/org-codespaces-list-ops.ts";
import * as OrgCodespacesOps from "./org-codespaces/org-codespaces-ops.ts";
import * as OrgCodespacesSql from "./org-codespaces/org-codespaces-sql.ts";
import * as ReturningOps from "./reach/returning-ops.ts";
import * as WaitingListOps from "./reach/waiting-list-ops.ts";
import * as MachineTimeActor from "./machine-time/machine-time-actor.ts";
import * as MachineTimeOps from "./machine-time/machine-time-ops.ts";
import * as MachineTimeSql from "./machine-time/machine-time-sql.ts";
import type * as MachineTime from "./machine-time/machine-time.ts";
import * as PlacesActor from "./places/places-actor.ts";
import * as PlacesOps from "./places/places-ops.ts";
import * as PlacesSql from "./places/places-sql.ts";
import type * as Places from "./places/places.ts";
import * as UsageActor from "./usage/usage-actor.ts";
import * as UsageOps from "./usage/usage-ops.ts";
import * as UsageSql from "./usage/usage-sql.ts";
import * as FactsOps from "./facts/facts-ops.ts";
import * as AgentReachOps from "./views/agent-reach-ops.ts";
import * as FactsSql from "./facts/facts-sql.ts";
import * as StopsOps from "./stops/stops-ops.ts";
import * as TimelineOps from "./timeline/timeline-ops.ts";
import * as TimelineSql from "./timeline/timeline-sql.ts";
import * as Timeline from "./timeline/timeline.ts";
import * as ViewsOps from "./views/views-ops.ts";
import * as ViewsSql from "./views/views-sql.ts";
import * as Views from "./views/views.ts";
import type * as Waiting from "./waiting/waiting.ts";
import * as WaitingOps from "./waiting/waiting-ops.ts";
import * as WaitingActor from "./waiting/waiting-actor.ts";
import * as WaitingSql from "./waiting/waiting-sql.ts";
import type * as Usage from "./usage/usage.ts";
import { countItems } from "@githost/lib/row-meter-part";
import { meterRows } from "@githost/lib/row-meter";
import { isNamed, noteUnnamed } from "@githost/lib/object-name";
import { noteSlowWrites } from "@githost/lib/slow-writes";
import { reads, requestReads, type Reads } from "@githost/directory/d1";

/** Every aspect's migrations, in the order they apply. A new aspect adds its spread here. */
const MIGRATIONS: readonly Migration[] = [
  ...QueueSql.migrations,
  ...TenantSql.migrations,
  ...DirectorySql.migrations,
  ...AuditSql.migrations,
  ...ReachSql.migrations,
  ...AuditNames.migrations,
  ...AuditRead.migrations,
  // After reach's own: its triggers are on `members`.
  ...OwnersSql.migrations,
  ...IngestSql.migrations,
  ...FeedSql.migrations,
  ...ReviewsSql.migrations,
  ...WikiTextSql.migrations,
  ...UsageSql.migrations,
  ...RetentionSql.migrations,
  ...ViewsSql.migrations,
  ...FactsSql.migrations,
  ...PlacesSql.migrations,
  ...MachineTimeSql.migrations,
  ...IssueTypesSql.migrations,
  // After reach's own: its trigger is on `logins`.
  ...OrgCodespacesSql.migrations,
  ...StatusSql.migrations,
  ...WaitingSql.migrations,
  ...TimelineSql.migrations,
  // Before the listing's own: filling what its rows need queues a telling, which reads these.
  ...NeedsSql.migrations,
  ...ListingSql.migrations,
  // After the directory's, the reviews' and the listing's: it fills from the goals, chains and titles they hold.
  ...AskedForSql.migrations,
  ...LimitLiftedSql.migrations,
  // After the listing's: whether there are agents already says from when it counts.
  ...AgentTimeSql.migrations,
  // After the listing's own: listing-run-cause/0002 reads the table it drops.
  ...TimelineSql.migrationsAfterListing,
  ...RefusedReplaySql.migrations,
  ...OutcomesSql.migrations,
  ...SpentSql.migrations,
  ...DeletedIssuesSql.migrations,
  // After the audit log's and reach's: its triggers write audit_entry and read `tenant`.
  ...BlocksSql.migrations,
  ...WebhooksSql.migrations,
  ...NamesKeptSql.migrations,
];

/** One page of a principal's list: 100, as every Tenant page. */
const PAGE = 100;

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

/** `?since=` as a time, or 0 (as far back as it's kept) where it's absent or not one. */
function sinceOf(raw: string | null): number {
  const n = Number(raw ?? "0");
  return Number.isFinite(n) && n > 0 ? n : 0;
}

const noContent = (): Response => new Response(null, { status: 204 });

/** `POST /reach/access/:repoId`'s grants, read without casts; undefined when any doesn't fit. */
function bulkGrantsOf(v: unknown): BulkAccessBody["grants"] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: { id: number; role: "admin" | "write" | "read" }[] = [];
  for (const g of v) {
    if (!isObject(g) || !isInt(g.id) || g.id < 1) return undefined;
    if (g.role !== "admin" && g.role !== "write" && g.role !== "read")
      return undefined;
    out.push({ id: g.id, role: g.role });
  }
  return out;
}

/** Whose key: `r12` or `a5`, or null for whichever there is. */
const scopeIn = (raw: unknown): string | null =>
  raw === undefined || raw === null
    ? null
    : typeof raw === "string" && /^[ra][1-9]\d{0,15}$/.test(raw)
      ? raw
      : contract("scope must be a repository's or an account's: r12, a5");

const isId = (v: unknown): v is number => isInt(v) && v > 0;

/** `PUT /waiting/key`'s body, for `agentId`, the agent its seal is for. */
function keyWaitIn(
  agentId: number,
  { ask, on }: Readonly<Record<string, unknown>>,
): Waiting.Key {
  if (typeof ask !== "string" || !/^[ra]\d+\.\d+$/.test(ask))
    return contract("ask: an ask's whole id, r12.3 or a5.3");
  if (on === null) return { agentId, ask, on };
  if (!isObject(on)) return contract("on: who was told, or null");
  const { account, repoId, at } = on;
  return (account === null || isId(account)) &&
    (repoId === null || isId(repoId)) &&
    isInt(at)
    ? { agentId, ask, on: { account, repoId, at } }
    : contract("on: {account, repoId, at}");
}

/** Whose questions these are to close: a person's own, or their Inbox's word for them (Done). */
function closerOf(access: Tenant.ContextAccess): number {
  if (!TenantAuth.isPrincipal(access)) return TenantAuth.claimedAgentId(access);
  const p = TenantAuth.principalOf(access);
  if (p.kind !== "user")
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "Only the person asked closes a question; an agent answers it",
    });
  return p.id;
}

/** `POST /waiting/closed`'s body. */
function closedIn({
  asker,
  on,
  message,
}: Readonly<Record<string, unknown>>): Waiting.Closed {
  if (asker !== null && !isId(asker))
    return contract("asker: an agent's id, or null");
  if (message !== undefined && typeof message !== "string")
    return contract("message: the message it was asked in");
  if (on === null)
    return asker === null
      ? contract("asker: whose messages, where on is null")
      : { asker, on, message };
  return isObject(on) && isId(on["repoId"]) && isId(on["number"])
    ? { asker, on: { repoId: on["repoId"], number: on["number"] } }
    : contract("on: {repoId, number}, or null");
}

const keyQueryOf = (url: URL): Reach.KeyQuery => ({
  repoId: requiredIntParam(url, "repoId"),
  accountId: requiredIntParam(url, "accountId"),
  homeId: requiredIntParam(url, "homeId"),
});

/** A page of the feed or reviews: at most this many. */
const PAGE_LIMIT = 100;
/** The longest `find`: two names of 39 with a slash between, and room to spare. */
const MAX_FIND = 100;

/** A query value among `values`; the first when absent; 400 otherwise. */
function oneOf<T extends string>(
  url: URL,
  name: string,
  values: readonly [T, ...T[]],
): T {
  const v = url.searchParams.get(name);
  if (v === null || v === "") return values[0];
  const found = values.find((x) => x === v);
  return found ?? contract(name + " must be one of " + values.join(", "));
}

/** `find`: part of a login, at most as long as one can be; undefined when absent or empty; 400 past that. */
function findParam(url: URL): string | undefined {
  const v = (url.searchParams.get("find") ?? "").trim();
  if (v.length > MAX_FIND)
    return contract(`find must be at most ${String(MAX_FIND)} characters`);
  return v === "" ? undefined : v;
}

/** The people a codespaces access call names: at most MAX_NAMED account ids. */
function namedOf(v: unknown): readonly number[] {
  if (!isIds(v) || v.length > OrgCodespaces.MAX_NAMED)
    return contract(
      "at most " + String(OrgCodespaces.MAX_NAMED) + " account ids",
    );
  return v;
}

/** A page cursor from the query; null when absent or empty. */
function cursorParam(url: URL): string | null {
  const v = url.searchParams.get("cursor");
  return v === null || v === "" ? null : v;
}

/** A repository list's order: `sort` (name when absent) and `direction` (its default when absent). */
function repoOrderOf(url: URL): Feed.RepoOrder {
  const sort = oneOf(url, "sort", ["name", "created", "updated", "pushed"]);
  const direction = oneOf(url, "direction", [
    sort === "name" ? "asc" : "desc",
    sort === "name" ? "desc" : "asc",
  ]);
  return { sort, direction };
}

/** An optional review kind in the query (`issue` or `pull`); null when absent. */
function optionalKind(url: URL, name: string): "issue" | "pull" | null {
  const v = url.searchParams.get(name);
  if (v === null || v === "") return null;
  return v === "issue" || v === "pull"
    ? v
    : contract(name + " must be issue or pull");
}

/** An optional seq in the query (0 or more); null when absent. */
function optionalSeq(url: URL, name: string): number | null {
  const v = url.searchParams.get(name);
  if (v === null || v === "") return null;
  const n = Number(v);
  return Number.isSafeInteger(n) && n >= 0
    ? n
    : contract(name + " must be a seq, 0 or more");
}

/** `ids`: a comma-separated page of agent ids (≤ MAX_AGENTS); null when absent. */
function agentIdsOf(url: URL): number[] | null {
  const v = url.searchParams.get("ids");
  if (v === null) return null;
  const ids = v === "" ? [] : v.split(",").map(Number);
  if (ids.length > FeedOps.MAX_AGENTS)
    contract("At most " + String(FeedOps.MAX_AGENTS) + " ids");
  if (!ids.every((n) => Number.isSafeInteger(n) && n > 0))
    contract("ids must be account ids");
  return ids;
}

/** A members-by-login cursor, `<accountId>:<lowered login>`; null from the start. */
function loginCursorOf(
  v: string | null,
): { readonly login: string; readonly accountId: number } | null {
  if (v === null || v === "") return null;
  const colon = v.indexOf(":");
  const accountId = Number(v.slice(0, colon));
  return colon > 0 && Number.isSafeInteger(accountId)
    ? { accountId, login: v.slice(colon + 1) }
    : contract("cursor is not one this list gave");
}

/**
 * A members page's query (`?after=&limit=&skip=&role=&sort=&cursor=`): by id after `after`, or with
 * `sort=login` by login from `cursor`; `role` owner or member keeps that role alone.
 */
function membersPageOf(url: URL, publicOnly: boolean): ReachOps.MembersPage {
  const role = url.searchParams.get("role");
  if (role !== null && role !== "" && !isMemberRole(role))
    return contract("role must be owner or member");
  return {
    role: role === null || role === "" ? null : role,
    limit: limitParam(url, PAGE),
    publicOnly,
    from:
      oneOf(url, "sort", ["id", "login"]) === "login"
        ? {
            by: "login",
            cursor: loginCursorOf(url.searchParams.get("cursor")),
          }
        : { by: "id", after: intParam(url, "after", 0), skip: skipParam(url) },
  };
}

/** A search's words (`q`, at most MAX_QUERY characters); null when absent. */
function optionalQuery(url: URL): string | null {
  const q = url.searchParams.get("q");
  if (q === null) return null;
  return q.length <= MAX_QUERY
    ? q
    : contract("q is at most " + String(MAX_QUERY) + " characters");
}

/** The longest search a list takes. */
const MAX_QUERY = 256;

/** An optional id in the query; null when absent. */
function optionalId(url: URL, name: string): number | null {
  const v = url.searchParams.get(name);
  return v === null || v === "" ? null : requiredIntParam(url, name);
}

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

/** A route this piece doesn't serve yet: the feed, reviews and views reads land with the event path. */
const notYet = (): never => {
  throw new HttpError({
    status: 501,
    type: "not-implemented",
    message: "This Tenant route isn't served yet",
  });
};

// ---- bodies ----

const MEMBER_ROLES: readonly MemberRole[] = ["owner", "member"];
const isMemberRole = (v: unknown): v is MemberRole =>
  typeof v === "string" && (MEMBER_ROLES as readonly string[]).includes(v);
const isUse = (v: unknown): v is Usage.Use =>
  typeof v === "string" && (UsageOps.USES as readonly string[]).includes(v);

/** A grant's or invitation's ref patterns (main's `ref_patterns`): normalized, or null for every ref. */
function refsOf(v: unknown): readonly string[] | null {
  if (v === undefined || v === null) return null;
  return Array.isArray(v) && v.length > 0 && v.every(validPattern)
    ? v.map(normalizePattern)
    : contract("refs must be a non-empty list of ref patterns, or null");
}

/** A limit a change may leave out, to stay as it is: undefined when it does. */
function ifGiven<T>(v: unknown, read: (v: unknown) => T): T | undefined {
  return v === undefined ? undefined : read(v);
}

/** A restored grant's limits, each said: one left out could only be lost. */
function bothLimits(body: Json): Pick<GrantPut, "refs" | "paths"> {
  if (body.refs === undefined || body.paths === undefined)
    return contract(
      "refs and paths must each be a list, or null for every one",
    );
  return { refs: refsOf(body.refs), paths: pathsOf(body.paths) };
}

/** The grant a change was made from, whole, or null for none. */
function grantSeen(v: unknown): GrantPut | null {
  if (v === null) return null;
  return isObject(v)
    ? { role: roleOf(v.role), ...bothLimits(v) }
    : contract("was must be a grant, or null for none");
}

/** A grant's or invitation's folders and files: normalized, or null for every path. */
function pathsOf(v: unknown): readonly string[] | null {
  if (v === undefined || v === null) return null;
  const paths = parsePaths(v, "paths");
  return typeof paths === "string" ? contract(paths) : paths;
}

function idsOf(body: Json): readonly number[] {
  return isIds(body.ids) ? body.ids : contract("ids must be a list of ids");
}

/**
 * POST /reach/roles' `chains`, by account, for at most its accounts: each everyone above it and its owner, who is
 * one more than the longest chain where that's an organization (the Inbox's ChainSql.linksOf).
 */
function chainsOf(v: unknown): ReadonlyMap<number, readonly number[]> {
  const chains = new Map<number, readonly number[]>();
  if (v === undefined) return chains;
  if (!Array.isArray(v) || v.length > MAX_ROLES_ACCOUNTS)
    return contract("chains must be a list, at most one for each account");
  for (const c of v) {
    if (
      !isObject(c) ||
      !isInt(c.accountId) ||
      !isIds(c.chain) ||
      c.chain.length > MAX_CHAIN + 1
    )
      return contract(
        "a chain names its accountId, and at most " +
          String(MAX_CHAIN + 1) +
          " ids",
      );
    chains.set(c.accountId, c.chain);
  }
  return chains;
}

function teamOf(body: Json): { readonly slug: string; readonly name: string } {
  if (!isStr(body.slug) || !/^[a-z0-9][a-z0-9-]{0,99}$/.test(body.slug))
    return contract("slug must be lowercase letters, digits and dashes");
  if (!isStr(body.name) || body.name.trim() === "" || body.name.length > 100)
    return contract("name must be 1–100 characters");
  return { slug: body.slug, name: body.name };
}

/** A `views/receive` body: its items checked one by one (a bad one refuses the batch). */
function receiveOf(body: Json): Views.ReceiveBody {
  if (!isInt(body.from) || !isInt(body.first) || body.first < 1)
    return contract("from and first must be ids");
  if (!Array.isArray(body.items)) return contract("items must be a list");
  const items = body.items.map(
    (v: unknown): Views.Item =>
      ViewsOps.parseItem(v) ??
      contract("an item isn't one a Tenant's outbox sends"),
  );
  return { from: body.from, first: body.first, items };
}

const isScopes = (
  v: unknown,
): v is Readonly<Record<string, "read" | "write">> =>
  isObject(v) && Object.values(v).every((l) => l === "read" || l === "write");

/** A `POST /reach/agents/:accountId/like` body (repo `made-copy`). */
function likeBodyOf(body: Json): {
  readonly makerId: number;
  readonly path: string;
  readonly repos: readonly number[] | null;
  readonly cap: number;
  readonly after: number;
} {
  const { makerId, path, repos, cap, after } = body;
  if (!isInt(makerId) || !isInt(after) || !isInt(cap))
    return contract("makerId, cap and after must be whole numbers");
  if (repos !== null && !(Array.isArray(repos) && repos.every(isInt)))
    return contract("repos must be null or ids");
  return { makerId, path: creatorPathOf(path), repos, cap, after };
}

const creatorPathOf = (path: unknown): string =>
  typeof path === "string" && /^(?:[0-9a-f]{16}){2,}$/.test(path)
    ? path
    : contract("path must be a creator path");

function roleOf(v: unknown): Role {
  return isRole(v) ? v : contract("role must be a repository role");
}

function invitationOf(body: Json): InvitationAsk {
  if (!isInt(body.inviteeId)) return contract("inviteeId must be an id");
  if (body.kind === "org") {
    if (!isMemberRole(body.role))
      return contract("role must be owner or member");
    return {
      kind: "org",
      repoId: null,
      inviteeId: body.inviteeId,
      role: body.role,
      refs: null,
      paths: null,
    };
  }
  if (body.kind === "repo") {
    if (!isInt(body.repoId)) return contract("repoId must be an id");
    return {
      kind: "repo",
      repoId: body.repoId,
      inviteeId: body.inviteeId,
      role: roleOf(body.role),
      refs: ifGiven(body.refs, refsOf),
      paths: ifGiven(body.paths, pathsOf),
    };
  }
  return contract("kind must be org or repo");
}

function reserveOf(body: Json): Usage.ReserveBody {
  if (!isInt(body.repoId) || !isInt(body.bytes) || !isUse(body.use))
    return contract("reserve takes {repoId, bytes, use, repo?, deletes?}");
  if (body.repo !== undefined && typeof body.repo !== "boolean")
    return contract("repo must be a boolean");
  if (body.deletes !== undefined && typeof body.deletes !== "boolean")
    return contract("deletes must be a boolean");
  if (body.counted !== undefined && typeof body.counted !== "boolean")
    return contract("counted must be a boolean");
  if (body.fetching !== undefined && typeof body.fetching !== "boolean")
    return contract("fetching must be a boolean");
  if (body.creator !== undefined && !isInt(body.creator))
    return contract("creator must be an id");
  if (body.restored !== undefined && typeof body.restored !== "boolean")
    return contract("restored must be a boolean");
  if (body.judge !== undefined && typeof body.judge !== "boolean")
    return contract("judge must be a boolean");
  if (body.guess !== undefined && typeof body.guess !== "boolean")
    return contract("guess must be a boolean");
  if (body.spare !== undefined && typeof body.spare !== "boolean")
    return contract("spare must be a boolean");
  if (body.along !== undefined && !isInt(body.along))
    return contract("along must be a whole number of bytes");
  return {
    repoId: body.repoId,
    bytes: body.bytes,
    use: body.use,
    repo: body.repo,
    deletes: body.deletes,
    counted: body.counted,
    fetching: body.fetching,
    restored: body.restored,
    judge: body.judge,
    guess: body.guess,
    spare: body.spare,
    along: body.along,
    creator: body.creator,
    agent: body.agent === undefined ? undefined : makingAgentOf(body.agent),
  };
}

const isPlaceKind = (v: unknown): v is Places.Kind =>
  typeof v === "string" && (PlacesOps.KINDS as readonly string[]).includes(v);

/** A cloud machine, as its place's ask and its charge say it. */
function machineOf(v: unknown): MachineTime.Machine {
  if (isObject(v) && isAgentSize(v.size)) {
    if (isInt(v.agentId)) return { agentId: v.agentId, size: v.size };
    if (isStr(v.codespace) && v.codespace.length <= 100)
      return { codespace: v.codespace, size: v.size };
  }
  return contract("machine takes {agentId, size} or {codespace, size}");
}

/** What a workflow's finished job used. */
function machineJobOf(v: unknown): MachineTime.Job {
  if (
    !isObject(v) ||
    !isInt(v.repoId) ||
    !isStr(v.path) ||
    !isStr(v.name) ||
    !isAgentSize(v.size) ||
    !isInt(v.ms) ||
    v.ms < 0
  )
    return contract("workflow takes {repoId, path, name, size, ms}");
  const { repoId, path, name, size, ms } = v;
  return { repoId, path, name, size, ms };
}

/** The stretch a container's charge is for. */
function machineStretchOf(v: unknown): MachineTime.Stretch {
  if (
    !isObject(v) ||
    !isStr(v.runnerId) ||
    !isInt(v.from) ||
    !isInt(v.to) ||
    v.to < v.from ||
    typeof v.end !== "boolean"
  )
    return contract(
      "machine takes {runnerId, agentId or codespace, size, from, to, end}",
    );
  return {
    ...machineOf(v),
    runnerId: v.runnerId,
    from: v.from,
    to: v.to,
    end: v.end,
  };
}

function machineLimitOf(body: Json): MachineTime.LimitSet {
  const { limitMicros } = body;
  if (
    limitMicros !== null &&
    (!isInt(limitMicros) ||
      limitMicros < 0 ||
      limitMicros > MachineTimeOps.MAX_LIMIT)
  )
    return contract(
      "limitMicros must be 0 to " +
        String(MachineTimeOps.MAX_LIMIT) +
        ", or null for none",
    );
  return { limitMicros };
}

function placesAskOf(body: Json): Places.Ask {
  const isName = (v: unknown): v is string =>
    isStr(v) && v !== "" && v.length <= PlacesOps.MAX_NAME;
  const { kind, holder, holds, wants } = body;
  if (!isPlaceKind(kind) || !isName(holder))
    return contract("places takes {kind, holder, holds, wants}");
  if (
    !Array.isArray(holds) ||
    !Array.isArray(wants) ||
    !holds.every(isName) ||
    !wants.every(isName) ||
    holds.length + wants.length > PlacesOps.MAX_NAMES
  )
    return contract(
      "holds and wants are names, at most " +
        String(PlacesOps.MAX_NAMES) +
        " together",
    );
  return {
    kind,
    holder,
    holds,
    wants,
    ...(body.machine === undefined ? {} : { machine: machineOf(body.machine) }),
  };
}

/** POST /projects/standing's body: {repos, teams}, repository ids and the Project's team ids. */
function standingAskOf(body: Json): {
  readonly repos: readonly number[];
  readonly teams: readonly number[];
} {
  const { repos, teams = [] } = body;
  const ids = (v: unknown): v is number[] =>
    Array.isArray(v) &&
    v.every((r) => typeof r === "number" && Number.isSafeInteger(r));
  if (!ids(repos)) return contract("repos must be repository ids");
  if (!ids(teams)) return contract("teams must be team ids");
  return { repos, teams };
}

/** POST /projects/roles-ended's body: {accountIds}, a Project's collaborators and those a change names. */
function rolesEndedAskOf(body: Json): readonly number[] {
  const { accountIds } = body;
  const ids = (v: unknown): v is number[] =>
    Array.isArray(v) &&
    v.length <= 2 * Projects.MAX_COLLABORATORS &&
    v.every((id) => typeof id === "number" && Number.isSafeInteger(id));
  return ids(accountIds)
    ? accountIds
    : contract("accountIds must be a Project's collaborators' ids");
}

/** POST /projects/roles-changing's body, as the Project sends it. */
function rolesChangingOf(body: Json): Projects.RolesChanging {
  const id = (v: unknown): v is number =>
    typeof v === "number" && Number.isSafeInteger(v) && v > 0;
  const { projectId, number, by, were } = body;
  if (
    !id(projectId) ||
    !id(number) ||
    !id(by) ||
    !Array.isArray(were) ||
    were.length > Projects.MAX_COLLABORATORS
  )
    return contract("a Project's change of roles must say whose, and by whom");
  return {
    projectId,
    number,
    by,
    were: were.map((w: unknown) => {
      const accountId: unknown = Reflect.get(Object(w), "accountId");
      const from: unknown = Reflect.get(Object(w), "from");
      if (
        !id(accountId) ||
        (from !== null &&
          from !== "read" &&
          from !== "write" &&
          from !== "admin")
      )
        return contract("each must be an account and the role it held");
      return { accountId, from };
    }),
  };
}

/** POST /projects's body: {title, ownerLogin}. */
function projectMakeOf(body: Json): TenantProjectsOps.ProjectMake {
  const { title, ownerLogin, template } = body;
  if (typeof title !== "string") return contract("title must be a string");
  if (typeof ownerLogin !== "string")
    return contract("ownerLogin must be a string");
  // A copy's template, passed on as it came: the new Project reads and checks it.
  return { title, ownerLogin, template: template ?? null };
}

/** An issue type's body, GitHub's: {name, is_enabled, description?, color?}. */
function issueTypeOf(body: Json): IssueTypes.Save {
  const save = IssueTypes.saveOf(body);
  return "wrong" in save ? contract(save.wrong) : save;
}

function placesSetOf(body: Json): Places.Set {
  const { kind, places } = body;
  if (!isPlaceKind(kind)) return contract("kind must be job or session");
  if (
    places !== null &&
    (!isInt(places) || places < 0 || places > PlacesOps.MAX_PLACES)
  )
    return contract(
      "places must be 0 to " + String(PlacesOps.MAX_PLACES) + ", or null",
    );
  return { kind, places };
}

function makingAgentOf(v: unknown): Usage.MakingAgent {
  if (
    !isObject(v) ||
    !isInt(v.id) ||
    (v.grantVersion !== null && !isInt(v.grantVersion)) ||
    !Array.isArray(v.chain) ||
    !v.chain.every(isInt) ||
    (v.makes !== "private" && v.makes !== "open" && v.makes !== "fork") ||
    typeof v.moved !== "boolean"
  )
    return contract("agent must be {id, grantVersion, chain, makes, moved}");
  return {
    id: v.id,
    grantVersion: v.grantVersion,
    chain: v.chain,
    makes: v.makes,
    moved: v.moved,
  };
}

function settleOf(body: Json): Usage.SettleBody {
  if (!isInt(body.repoId) || (body.id !== undefined && !isStr(body.id)))
    return contract(
      "settle takes {repoId, id?, reservationId?, stored?, repos?, gone?}",
    );
  const { stored } = body;
  if (
    stored !== undefined &&
    !(isObject(stored) && isInt(stored.bytes) && isInt(stored.at))
  )
    return contract("stored must be {bytes, at}");
  if (body.reservationId !== undefined && !isStr(body.reservationId))
    return contract("reservationId must be a string");
  const repos = body.repos;
  if (repos !== undefined && repos !== -1 && repos !== 0 && repos !== 1)
    return contract("repos must be -1, 0 or 1");
  if (body.gone !== undefined && body.gone !== true)
    return contract("gone must be true, or left out");
  return {
    repoId: body.repoId,
    id: body.id,
    reservationId: body.reservationId,
    stored:
      stored === undefined
        ? undefined
        : { bytes: Number(stored.bytes), at: Number(stored.at) },
    repos,
    gone: body.gone,
  };
}

function imagesOf(body: Json): Usage.ImagesBody {
  if (!isInt(body.repoId) || !isInt(body.bytes))
    return contract("images takes {repoId, bytes, reservationId?}");
  if (body.reservationId !== undefined && !isStr(body.reservationId))
    return contract("reservationId must be a string");
  return {
    repoId: body.repoId,
    bytes: body.bytes,
    reservationId: body.reservationId,
  };
}

function ciChargeOf(body: Json): Usage.CiChargeBody {
  if (!isStr(body.chargeKey) || !isStr(body.period) || !isInt(body.seconds))
    return contract("charge takes {chargeKey, period, seconds}");
  return {
    chargeKey: body.chargeKey,
    period: body.period,
    seconds: body.seconds,
    ...(body.machine === undefined
      ? {}
      : { machine: machineStretchOf(body.machine) }),
    ...(body.workflow === undefined
      ? {}
      : { workflow: machineJobOf(body.workflow) }),
  };
}

function engineOf(body: Json): Usage.EngineBody {
  if (!isStr(body.id) || !isInt(body.seconds))
    return contract("engine takes {id, seconds}");
  return { id: body.id, seconds: body.seconds };
}

/** `?chain=1,2,3`: the ids, in order; empty for a person. */
function chainParam(url: URL): readonly number[] {
  const raw = url.searchParams.get("chain");
  if (raw === null || raw === "") return [];
  const ids = raw.split(",").map(Number);
  return ids.every((n) => Number.isSafeInteger(n) && n > 0)
    ? ids
    : contract("chain must be comma-separated ids");
}

/** `kinds`: comma-separated feed kinds; undefined for absent or empty, every kind. */
function optionalKinds(url: URL): readonly string[] | undefined {
  const raw = url.searchParams.get("kinds");
  return raw === null || raw === ""
    ? undefined
    : (Feed.kindsOf(raw) ?? contract(Feed.KINDS_SAID));
}

/** A path parameter the matched route names. */
function param(params: Readonly<Record<string, string>>, name: string): number {
  return idSegment(params[name] ?? "");
}

/**
 * A unit of work's context over `kept`: the entity and the active stream read and set through to it,
 * so every unit sees the same, and the unit's own directory Reads.
 */
function unitOf(kept: Tenant.Kept, directory: Reads): Tenant.Context {
  return {
    env: kept.env,
    storage: kept.storage,
    sql: kept.sql,
    get entity() {
      return kept.entity;
    },
    set entity(entity) {
      kept.entity = entity;
    },
    get activeStream() {
      return kept.activeStream;
    },
    set activeStream(stream) {
      kept.activeStream = stream;
    },
    askers: kept.askers,
    directory,
  };
}

/** What a deleted organization's Tenant answers a repository of its that asks to start CI. */
const orgDeleted = (): HttpError =>
  new HttpError({
    status: 403,
    type: "org-deleted",
    message: "Its organization was deleted, so nothing of it starts",
  });

class TenantDomain extends DurableObject<Env> {
  /** What outlives a unit of work. Each unit's context is a view of it (unitOf). */
  context: Tenant.Kept | undefined;
  /** The schema, checked once per wake (lib/migrate.ts Schema). */
  readonly schema: Schema;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    noteUnnamed("Tenant", ctx.id);
    this.context = undefined;
    this.schema = new Schema(ctx.storage, MIGRATIONS);
  }

  override async fetch(request: Request): Promise<Response> {
    try {
      // The request is a unit of work: one directory Reads for all of it (packages/directory d1.ts).
      return await this.route(request, requestReads(this.env.directory));
    } catch (error) {
      if (!(error instanceof HttpError) || error.status === 500)
        console.error(failureLine("unexpected error", error));
      return toHttpErrorResponse(error);
    } finally {
      if (!request.bodyUsed) await request.body?.pipeTo(new WritableStream());
      // Arm the alarm from the queue (backend-actor): what a request queued runs after it, the
      // directory's copy of its agents' counts too when its grants changed.
      if (this.context !== undefined) {
        AgentReachOps.queueIfMarked(this.context, Date.now());
        await QueueOps.scheduleNextAlarm(this.context, Date.now());
      }
      void noteSlowWrites("Tenant", this.ctx);
    }
  }

  /** The alarm: the actor queue's drain, one message at a time. */
  override async alarm(alarmInfo?: AlarmInvocationInfo): Promise<void> {
    const context = this.kept();
    if (context === undefined) return;
    try {
      await QueueOps.drain<Tenant.Kept, Messages.Message>(context, {
        retrying: alarmInfo?.isRetry,
        entity: "tenant:t" + String(context.entity.tenantId),
        ...QueueOps.drainBudget<Tenant.Kept, Messages.Message>(
          ALARM_BUDGETS.TenantDomain - TELL_STUCK_COST,
          Messages.policies,
          // Each message is a unit of work: its own Reads, made as it starts.
          (access, message) =>
            Messages.receive(
              { context: unitOf(access.context, reads(this.env.directory)) },
              message,
            ),
          // Each message is also charged its Reads' one found() retry (d1.ts).
          FOUND_RETRIES,
        ),
        policies: Messages.policies,
        tellStuck: (stuck) =>
          tellStuck(
            this.env.directory,
            {
              object: this.ctx.id.toString(),
              kind: "tenant",
              number: context.entity.tenantId,
            },
            stuck,
            Date.now(),
          ),
        retryAfter: (attempts, retry) =>
          Math.min(retry.baseMs * 2 ** Math.max(0, attempts - 1), retry.capMs),
      });
    } finally {
      // A delivery's received grants mark agents too.
      AgentReachOps.queueIfMarked(context, Date.now());
      await QueueOps.scheduleNextAlarm(context, Date.now());
      void noteSlowWrites("Tenant", this.ctx);
    }
  }

  /**
   * A unit's view of what the Domain holds now, as it is in memory (no row read afresh), else
   * undefined: for a test that set something on the kept state and runs what follows on it.
   */
  view(directory: Reads): Tenant.Context | undefined {
    return this.context === undefined
      ? undefined
      : unitOf(this.context, directory);
  }

  /**
   * The Domain's context for one unit of work if constructed, else undefined: the kept state, and
   * `directory`, the unit's one Reads.
   */
  initContext(directory: Reads): Tenant.Context | undefined {
    const kept = this.kept();
    return kept === undefined ? undefined : unitOf(kept, directory);
  }

  /** What the Domain keeps if constructed, else undefined. */
  kept(): Tenant.Kept | undefined {
    // Never constructed (or wiped): nothing to read, and nothing written; the schema is checked
    // once per wake (lib/migrate.ts Schema).
    if (!this.schema.built()) return undefined;
    const entity = TenantSql.select(this.ctx.storage.sql);
    if (entity === undefined) return undefined;
    if (this.context !== undefined) {
      this.context.entity = entity;
      return this.context;
    }
    this.context = {
      env: this.env,
      storage: this.ctx.storage,
      sql: this.ctx.storage.sql,
      entity,
      activeStream: undefined,
      askers: new Map(),
    };
    // Once an instance wakes: what its migrations left pending (search's backfill).
    FactsOps.resume(this.context, Date.now());
    // On new code, what ingest refused is taken again (a deploy may have fixed why).
    RefusedReplayOps.woke(this.context, RefusedReplayOps.codeOf(this.context));
    OwnersOps.queueAt(this.context, Date.now());
    BlocksTell.queueUntold(this.context);
    // Its limits, and what settles what they ease, or neither.
    const { context } = this;
    context.storage.transactionSync(() =>
      MachineTimeActor.followPlan(context, Date.now()),
    );
    return this.context;
  }

  /** Nothing left here, its alarm too. */
  private async empty(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    if (this.context !== undefined) QueueOps.forget(this.context);
    this.context = undefined;
    this.schema.forget();
  }

  async route(request: Request, directory: Reads): Promise<Response> {
    const url = new URL(request.url);
    const keys = await importIssuerKeys(
      this.env.PRINCIPAL_PUBLIC_KEYS,
      this.env.SERVICE_PUBLIC_KEYS,
    );
    const opened = await getAuthClaims(request, {
      keys,
      self: "repo",
    });
    const { route, params } = matchRoute(
      TENANT_ROUTES,
      request.method,
      url.pathname,
    );
    requireAccepted(route, opened);
    const key = route.method + " " + route.path;
    if (key === "POST /") return this.construct(request, directory);
    if (key === "DELETE /") {
      await this.empty();
      return noContent();
    }
    if (this.kept() === undefined) return notFound();
    await this.requireFreshSeal(opened, directory);
    // Re-read the entity after the await: another request may have changed it meanwhile.
    const context = this.initContext(directory);
    if (context === undefined) return notFound();
    const access: Tenant.ContextAccess = {
      context,
      opened,
      reason: readReason(request.headers),
    };
    // A deleted organization is found by nobody (githost/githost#362): only githost's own objects
    // reach it, which its agents' stopping, its owners' standing and the purge are made of.
    if (context.entity.deletion !== undefined && !TenantAuth.isGithost(access))
      return notFound();
    switch (route.aspect) {
      case "tenant": {
        if (key === "GET /removal") {
          const { deletion } = context.entity;
          const answer: Tenant.Removal = {
            deletion:
              deletion === undefined
                ? null
                : { at: deletion.at, until: deletion.until },
            repos: OrgStandsSql.selectRepos(context.sql, 0, 8).map((r) => r.id),
          };
          return json(answer);
        }
        if (key === "POST /org-removed") {
          const over = await OrgGoneOps.go(
            context,
            await readObject(request),
            Date.now(),
          );
          if (over) await this.empty();
          return json({
            answer: over ? "gone" : "going",
          } satisfies Tenant.GoneAnswer);
        }
        // An org's base role is its members' to know (main's default_repository_permission).
        const outsider =
          TenantAuth.isPrincipal(access) &&
          !TenantAuth.isInside(access, TenantAuth.principalOf(access));
        const answer: Tenant.Answer = {
          ...TenantSql.val(context.entity),
          base: outsider ? null : ReachSql.selectBase(context.sql),
        };
        return json(answer);
      }
      case "ingest":
        if (key === "GET /ingest/refused")
          return json(IngestOps.refused(context, url));
        return key === "POST /ingest/replay"
          ? json(IngestOps.replay(context, await readObject(request)))
          : json(IngestOps.deliver(context, await readObject(request)));
      case "audit":
        if (request.method === "GET")
          return json(await AuditRead.list(access, url));
        if (key === "POST /audit/restores")
          RestoresOps.asked(
            access,
            RestoresOps.parse(await readObject(request)),
            Date.now(),
          );
        else AuditCopies.keep(access, await readObject(request), Date.now());
        return noContent();
      case "directory":
        return this.directory(access, key, url, params, request);
      case "reach": {
        const { epoch } = context.entity;
        const answer = await this.reach(access, key, url, params, request);
        // A change here holds on the next read of the repositories told, before this answers; the
        // queue tells any more of them (reach-askers-ops.ts).
        if (request.method !== "GET" && context.entity.epoch !== epoch)
          await ReachAskersOps.tell(
            context,
            params["repoId"] === undefined ? null : param(params, "repoId"),
          );
        return answer;
      }
      case "usage":
        return this.usage(access, key, request);
      case "agent-time":
        return this.agentTime(access, key, params, request);
      case "places":
        return this.places(access, key, request);
      case "issue-types":
        return this.issueTypes(access, key, params, request);
      case "blocks":
        return this.blocks(access, key, params);
      case "org-hooks":
        return (
          (await routeOrgHooks(access, key, params, request, url)) ?? notFound()
        );
      case "org-codespaces":
        return this.orgCodespaces(access, key, params, url, request);
      case "account-keys":
        return this.accountKeys(access, key, params, url, request);
      case "projects":
        if (key === "POST /projects/standing")
          return json(
            TenantProjectsOps.standingWith(
              access,
              standingAskOf(await readObject(request)),
            ),
          );
        if (key === "POST /projects/roles-ended")
          return json(
            TenantProjectsOps.rolesEnded(
              access.context,
              rolesEndedAskOf(await readObject(request)),
            ),
          );
        if (key === "POST /projects/roles-changing") {
          TenantProjectsToldOps.changing(
            access.context,
            rolesChangingOf(await readObject(request)),
            Date.now(),
          );
          return new Response(null, { status: 204 });
        }
        return key === "GET /projects/standing"
          ? json(TenantProjectsOps.listStanding(access))
          : json(
              await TenantProjectsOps.create(
                access,
                projectMakeOf(await readObject(request)),
              ),
              201,
            );
      case "feed":
        return this.feed(access, key, url);
      case "asked-for":
        if (key === "PUT /agents/goals") {
          const goals = AskedForOps.toldAgainOf(await readObject(request));
          access.context.storage.transactionSync(() => {
            AskedForOps.toldAgain(access.context, goals);
          });
          return noContent();
        }
        if (key === "GET /agents/goals")
          return json(AskedForOps.during(access, url.searchParams));
        if (key === "GET /agents/asked")
          return json(
            await AskedForOps.own(
              access,
              AskedForOps.ownQueryOf(url.searchParams),
            ),
          );
        return json(
          await AskedForOps.find(access, AskedForOps.queryOf(url.searchParams)),
        );
      case "listing":
        if (key === "POST /agents/startable")
          return json(
            StartableOps.startable(
              access,
              StartableOps.bodyOf(await readObject(request)),
            ),
          );
        if (key === "GET /agents/listing/given")
          return json(
            await ListingOps.given(
              access,
              ListingOps.issueOf(url.searchParams),
            ),
          );
        return key === "GET /agents/listing/rows"
          ? json(
              await ListingOps.rows(
                access,
                ListingOps.idsOf(url.searchParams),
                ListingOps.withMeAsked(url.searchParams),
                ListingOps.retiredAsked(url.searchParams),
              ),
            )
          : key === "GET /agents/home"
            ? json(
                SpendOps.home(
                  access,
                  SpendOps.boundsOf(url.searchParams, Date.now()),
                  SpentOps.boundsOf(url.searchParams, Date.now(), "month"),
                  // Since when what got done counts: absent or not a time, as far back as it's kept.
                  sinceOf(url.searchParams.get("since")),
                  Date.now(),
                ),
              )
            : key === "GET /agents/said"
              ? json(
                  await ListingOps.said(
                    access,
                    {
                      creatorId: url.searchParams.has("creatorId")
                        ? requiredIntParam(url, "creatorId")
                        : null,
                      repoId: null,
                      after: null,
                      limit: limitParam(url, Status.MAX_PAGE),
                    },
                    Listing.MAX_LED,
                    Date.now(),
                  ),
                )
              : key === "GET /agents/incidents"
                ? json(ListingOps.incidents(access))
                : key === "GET /agents/spend"
                  ? json(
                      SpendOps.spend(
                        access,
                        SpendOps.boundsOf(url.searchParams, Date.now()),
                        Date.now(),
                      ),
                    )
                  : json(
                      await ListingOps.list(
                        access,
                        ListingOps.queryOf(url.searchParams),
                      ),
                    );
      case "spent": {
        const bounds = SpentOps.boundsOf(url.searchParams, Date.now());
        return json(
          SpentOps.read(
            access,
            bounds,
            SpentOps.ofDay(url.searchParams, bounds),
            Date.now(),
          ),
        );
      }
      case "stops":
        return json(await StopsOps.left(access, param(params, "accountId")));
      case "views":
        return this.views(access, key, params, request);
      case "status":
        return this.status(access, key, url, params, request);
      case "waiting":
        if (key === "PUT /waiting/key") {
          WaitingActor.setKey(
            context,
            keyWaitIn(
              TenantAuth.claimedAgentId(access),
              await readObject(request),
            ),
          );
          return noContent();
        }
        if (key === "POST /waiting/closed") {
          WaitingActor.closeQuestions(
            context,
            closerOf(access),
            closedIn(await readObject(request)),
            Date.now(),
          );
          return noContent();
        }
        if (key === "GET /waiting/answers")
          return json(WaitingOps.answers(access));
        return json(WaitingOps.waiting(access, Date.now()));
      case "timeline":
        return this.timeline(access, key, url, request);
      case "reviews":
        return json(
          ReviewsOps.list(context, TenantAuth.readerOf(access), {
            filter: oneOf(url, "filter", ["all", "involved", "authored"]),
            state: oneOf(url, "state", ["open", "closed", "all"]),
            repoId: optionalId(url, "repoId"),
            kind: optionalKind(url, "kind"),
            q: optionalQuery(url),
            sort: oneOf(url, "sort", ["updated", "waiting"]),
            narrow: ReviewsNarrow.narrowOf(url.searchParams),
            cursor: cursorParam(url),
            limit: limitParam(url, PAGE_LIMIT),
          }),
        );
      default:
        return notYet();
    }
  }

  /**
   * An agent's seal names the version auth sealed; its home Tenant (its owner's) holds the latest. An
   * older one, or none where the home holds a version past 0, is 401 `grant-stale`, and the front fetches a
   * fresh seal once. An agent its home doesn't know, or that has been revoked or retired, is 403 `no-grant`
   * (fail closed). This is the +1 subrequest every principal route counts, and no subrequest when the
   * agent's home is this Tenant.
   */
  async requireFreshSeal(
    opened: OpenedClaims | undefined,
    directory: Reads,
  ): Promise<void> {
    // The route has just read the entity: what's kept will do, with no row read again.
    const context = this.view(directory);
    const c = actingAgent(opened);
    if (opened === undefined || context === undefined || c === undefined)
      return;
    if (c.owner === null) return;
    const home = await TenantAuth.homeStanding(context, c.id, c.owner);
    checkGrantVersion(opened.claims, home.version);
    if (home.ended) agentEnded();
  }

  /**
   * `POST /`: the body must name this object (400 `wrong-tenant`). An organization's first owner,
   * a person, is its owner from the same transaction (422 `first-owner` without one, or for a
   * person's Tenant with one), unless the body says `ownerless: true` for an organization with
   * no first owner (the instance's own org). 409 `constructed` once it exists.
   */
  async construct(request: Request, directory: Reads): Promise<Response> {
    const body = await readObject(request);
    if (
      !isInt(body.tenantId) ||
      !Tenant.isKind(body.kind) ||
      !isIntOrNull(body.firstOwner) ||
      (body.ownerless !== undefined && typeof body.ownerless !== "boolean")
    )
      return contract(
        "construct takes {tenantId, kind, firstOwner, ownerless?}",
      );
    const def: Tenant.Def = { tenantId: body.tenantId, kind: body.kind };
    const firstOwner = body.firstOwner;
    const ownerless = body.ownerless === true;
    if (!isNamed(this.env.TenantDomain, this.ctx.id, Tenant.objectName(def)))
      throw new HttpError({
        status: 400,
        type: "wrong-tenant",
        message: "The body names another tenant.",
      });
    const org = def.kind === "Organization";
    if (ownerless ? !org || firstOwner !== null : org !== (firstOwner !== null))
      throw new HttpError({
        status: 422,
        type: "first-owner",
        message: ownerless
          ? "Only an organization, with no first owner, is created ownerless."
          : "An organization is created with its first owner, and only an organization.",
      });
    this.schema.build();
    const storage = this.ctx.storage;
    const made = storage.transactionSync(() => {
      if (TenantSql.select(storage.sql) !== undefined)
        throw new HttpError({
          status: 409,
          type: "constructed",
          message: "This tenant is already constructed.",
        });
      const entity = TenantSql.insert(storage.sql, def, Date.now());
      AuditNames.begin(storage.sql, Date.now());
      // A founded organization's members read its repositories until an owner says otherwise,
      // as on GitHub (and main); the built-in ownerless org grants nothing by membership.
      // (Only an organization has a first owner.)
      if (firstOwner !== null) {
        const by: Audit.By = {
          kind: "user",
          id: firstOwner,
          owner: null,
          chain: [],
        };
        AuditActs.following(
          { storage },
          Date.now(),
          "organization-made",
          () => {
            ReachSql.putMember(storage.sql, firstOwner, "owner");
            ReachSql.putBase(storage.sql, "read");
          },
          AuditActs.causeBy(by),
        );
      }
      return entity;
    });
    const context = this.initContext(directory);
    if (firstOwner !== null && context !== undefined) {
      const now = Date.now();
      // The first owner's login, for the people list's order.
      ReachLoginsOps.joined(context, now);
      // Their home learns the membership as any member's does (reach-ops putMember): until it
      // does, their own lists and the repositories they read through it don't include this org.
      // Delivered now (1); a failed delivery stays queued for the alarm.
      const home = storage.transactionSync(() =>
        ViewsOps.standingChanged(context, firstOwner, now),
      );
      if (home !== null) await ViewsOps.deliver(context, home);
    }
    return json(TenantSql.val(made), 201);
  }

  async directory(
    access: Tenant.ContextAccess,
    key: string,
    url: URL,
    params: Readonly<Record<string, string>>,
    request: Request,
  ): Promise<Response> {
    const context = access.context;
    const reader = TenantAuth.readerOf(access);
    switch (key) {
      case "GET /directory/repos": {
        const sort = url.searchParams.get("sort") ?? "name";
        const direction = url.searchParams.get("direction");
        const owner = url.searchParams.get("ownerId");
        if (
          sort !== "name" &&
          sort !== "created" &&
          sort !== "updated" &&
          sort !== "pushed"
        )
          return contract("sort must be name, created, updated or pushed");
        if (direction !== null && direction !== "asc" && direction !== "desc")
          return contract("direction must be asc or desc");
        const privacy = url.searchParams.get("privacy");
        if (privacy !== null && privacy !== "public" && privacy !== "private")
          return contract("privacy must be public or private");
        const fork = url.searchParams.get("fork");
        if (fork !== null && fork !== "true" && fork !== "false")
          return contract("fork must be true or false");
        const template = url.searchParams.get("template");
        if (template !== null && template !== "true")
          return contract("template must be true");
        return json(
          await DirectoryOps.listRepos(context, reader, {
            ownerId:
              owner === null || owner === ""
                ? null
                : requiredIntParam(url, "ownerId"),
            sort,
            direction,
            cursor: url.searchParams.get("cursor"),
            limit: limitParam(url, MAX_LIST_REPOS),
            skip: skipParam(url),
            ...(privacy === null ? {} : { privacy }),
            ...(fork === null ? {} : { fork: fork === "true" }),
            ...(template === null ? {} : { template: true }),
          }),
        );
      }
      case "POST /directory/repos/by-name": {
        const body = await readObject(request);
        if (!isStrs(body.names))
          return contract("names must be a list of names");
        countItems(body.names.length);
        {
          const { repos } = DirectoryOps.byName(context, reader, body.names);
          return json({ repos: AskedForOps.withWorking(access, repos) });
        }
      }
      case "GET /directory/repos/shown":
        return json(DirectoryOps.shownRepos(context, url.searchParams));
      case "GET /directory/repos/:repoId/agents":
        return json(
          DirectoryOps.agentsWithRole(
            context,
            param(params, "repoId"),
            url.searchParams,
          ),
        );
      case "GET /directory/search":
        return json(
          DirectoryOps.search(
            context,
            reader,
            url.searchParams.get("q") ?? "",
            DirectoryNarrow.searchNarrowOf(url.searchParams),
            url.searchParams.get("cursor"),
            limitParam(url, MAX_LIST_REPOS),
          ),
        );
      case "DELETE /directory/repos/:repoId":
        DirectoryOps.unlist(
          context,
          param(params, "repoId"),
          Audit.parseCause((await readObject(request))["cause"]),
        );
        return noContent();
      case "POST /directory/accounts/which":
        return json(
          DirectoryOps.accounts(context, idsOf(await readObject(request))),
        );
      default:
        return notFound();
    }
  }

  async reach(
    access: Tenant.ContextAccess,
    key: string,
    url: URL,
    params: Readonly<Record<string, string>>,
    request: Request,
  ): Promise<Response> {
    const context = access.context;
    const now = Date.now();
    switch (key) {
      case "GET /reach/role": {
        const homeId = url.searchParams.get("homeId");
        const chain = chainParam(url);
        if (chain.length > MAX_CHAIN)
          throw new HttpError({
            status: 400,
            type: "chain-too-long",
            message: "At most " + String(MAX_CHAIN) + " links",
          });
        const accountId = requiredIntParam(url, "accountId");
        // auth's wake check asks only about its agent.
        if (access.opened?.iss === "auth")
          ReachOps.requireOwnRole(access, accountId);
        return json(
          await ReachOps.role(context, {
            repoId: requiredIntParam(url, "repoId"),
            accountId,
            chain,
            homeId:
              homeId === null || homeId === ""
                ? null
                : requiredIntParam(url, "homeId"),
            ...(url.searchParams.get("asker") === null
              ? {}
              : { asker: requiredIntParam(url, "asker") }),
            ...(url.searchParams.get("deletedOwner") === null
              ? {}
              : { deletedOwner: requiredIntParam(url, "deletedOwner") }),
          }),
        );
      }
      case "GET /reach/mentioned": {
        const chain = chainParam(url);
        if (chain.length > MAX_CHAIN)
          throw new HttpError({
            status: 400,
            type: "chain-too-long",
            message: "At most " + String(MAX_CHAIN) + " links",
          });
        return json(
          ReachOps.mentioned(access, TenantAuth.principalOf(access), {
            repoId: requiredIntParam(url, "repoId"),
            agentId: requiredIntParam(url, "agentId"),
            chain,
          }),
        );
      }
      case "GET /reach/standings/:accountId":
        return json(ReachOps.standingOf(context, param(params, "accountId")));
      case "GET /reach/key-standing":
        return json(await ReachKeysOps.keyStanding(context, keyQueryOf(url)));
      case "GET /reach/account-key-standing":
        return json(
          await ReachKeysOps.accountKeyStanding(context, {
            accountId: requiredIntParam(url, "accountId"),
            homeId: requiredIntParam(url, "homeId"),
            repoId: url.searchParams.has("repoId")
              ? requiredIntParam(url, "repoId")
              : null,
          }),
        );
      case "POST /reach/account-keys-admit": {
        const { accountId, agentIds } = await readObject(request);
        if (
          !isId(accountId) ||
          !Array.isArray(agentIds) ||
          agentIds.length > Keys.MAX_USERS ||
          !agentIds.every(isId)
        )
          return contract("accountId, and agentIds: at most a key's");
        return json(
          ReachKeysOps.admitAccountKeys(context, { accountId, agentIds }),
        );
      }
      case "PUT /reach/agent-key-names": {
        const { scope, keys } = await readObject(request);
        const named = scopeIn(scope);
        if (named === null || !Array.isArray(keys) || keys.length > 100)
          return contract("scope, and keys: at most 100");
        ReachKeysOps.nameAgentKeys(context, {
          scope: named,
          keys: keys.map((k: unknown): Reach.AgentKeyName => {
            const { agentId, number, name, until, asked } = isObject(k)
              ? k
              : {};
            return isId(agentId) &&
              isId(number) &&
              (name === null || typeof name === "string") &&
              (until === null || isInt(until))
              ? { agentId, number, name, until, asked: asked === true }
              : contract("keys: [{agentId, number, name, until}]");
          }),
        });
        return noContent();
      }
      case "PUT /reach/repo-keys": {
        const { repoId, keys } = await readObject(request);
        if (!isId(repoId) || !isInt(keys) || keys < 0)
          return contract("repoId, and keys: how many");
        ReachSql.putRepoKeys(context.sql, { repoId, keys });
        return noContent();
      }
      case "POST /reach/key-names": {
        const { asked } = await readObject(request);
        if (!Array.isArray(asked) || asked.length > AccountKeys.MAX_NAMES)
          return contract("asked: at most " + String(AccountKeys.MAX_NAMES));
        return json(
          AccountKeysOps.names(
            context,
            asked.map((a: unknown): AccountKeys.NamesAsk => {
              const { agentId, name } = isObject(a) ? a : {};
              return isId(agentId) && typeof name === "string"
                ? { agentId, name }
                : contract("asked: [{agentId, name}]");
            }),
          ),
        );
      }
      case "GET /reach/key-saver":
        return json(
          ReachKeysOps.keySaver(context, {
            accountId: requiredIntParam(url, "accountId"),
            above: requiredIntParam(url, "above"),
          }),
        );
      case "GET /reach/key-grant":
        return json(
          ReachKeysOps.keyGrant(context, requiredIntParam(url, "accountId")),
        );
      case "PUT /reach/agent-keys/:accountId": {
        const { repoId } = await readObject(request);
        ReachKeysOps.noteAgentKeys(
          context,
          param(params, "accountId"),
          isInt(repoId) && repoId > 0
            ? repoId
            : contract("repoId must be an id"),
        );
        return new Response(null, { status: 204 });
      }
      case "GET /reach/agent-keys/:accountId/uses":
        return json(
          await ReachKeysOps.agentKeyUses(
            access,
            param(params, "accountId"),
            intParam(url, "after", 0),
          ),
        );
      case "GET /reach/keys-by/:accountId":
        return json(
          await ReachKeysOps.keysBy(
            access,
            param(params, "accountId"),
            url.searchParams.get("after"),
          ),
        );
      case "GET /reach/agent-keys/:accountId":
        return json(
          ReachKeysOps.agentKeys(context, param(params, "accountId")),
        );
      case "POST /reach/members/which": {
        const caller = isService(access.opened)
          ? null
          : TenantAuth.standingOf(access, TenantAuth.requireInside(access));
        return json(
          ReachOps.which(context, idsOf(await readObject(request)), caller),
        );
      }
      case "GET /reach/members":
        // auth's `members` pages an org's owners to deliver its account notices.
        if (!isService(access.opened)) TenantAuth.requireInside(access);
        return json(ReachOps.members(context, membersPageOf(url, false)));
      // GitHub's public members: to anyone, a stranger too.
      case "GET /reach/public-members":
        return json(ReachOps.members(context, membersPageOf(url, true)));
      case "GET /reach/public-members/:accountId":
        return json(ReachOps.publicMember(context, param(params, "accountId")));
      case "PUT /reach/public-members/:accountId":
        ReachOps.setPublic(access, param(params, "accountId"), true);
        return noContent();
      case "DELETE /reach/public-members/:accountId":
        ReachOps.setPublic(access, param(params, "accountId"), false);
        return noContent();
      case "GET /reach/members/:accountId/leaving":
        TenantAuth.requireOwner(access, "read");
        return json(
          await AccessSetOps.leaving(context, param(params, "accountId")),
        );
      case "PUT /reach/members/:accountId": {
        const body = await readObject(request);
        if (!isMemberRole(body.role))
          return contract("role must be owner or member");
        const put = await ReachOps.putMember(
          access,
          param(params, "accountId"),
          body.role,
          now,
        );
        // A role change reaches the member's home before this answers, as a removal does.
        if (put.home !== null) await ViewsOps.deliver(access.context, put.home);
        return json(put.member);
      }
      case "PUT /reach/by-admin/members/:accountId": {
        const body = await readObject(request);
        if (!isMemberRole(body.role))
          return contract("role must be owner or member");
        const put = await ReachOps.putMemberByAdmin(
          access,
          param(params, "accountId"),
          body.role,
          now,
        );
        if (put.home !== null) await ViewsOps.deliver(access.context, put.home);
        return json(put.member);
      }
      case "PUT /reach/owners/:accountId": {
        const put = await ReachOps.nameOwner(
          access,
          param(params, "accountId"),
          now,
        );
        if (put.home !== null) await ViewsOps.deliver(access.context, put.home);
        return json(put.member);
      }
      case "POST /reach/owners/tell":
        await OwnersOps.tell(context, now);
        return noContent();
      case "DELETE /reach/members/:accountId": {
        const home = await ReachOps.removeMember(
          access,
          param(params, "accountId"),
          now,
          url.searchParams.get("keep") === "1",
        );
        // The removed account's home hears it before this answers (one call; the queue retries a
        // failure), so a cached page can't outlive the membership.
        if (home !== null) await ViewsOps.deliver(access.context, home);
        return noContent();
      }
      case "GET /reach/base/only":
        return json(await ReachOps.baseOnly(access));
      case "PUT /reach/base": {
        const body = await readObject(request);
        if (body.base !== null && !isRole(body.base))
          return contract("base must be a repository role or null");
        ReachOps.putBase(access, body.base);
        return noContent();
      }
      case "POST /reach/roles": {
        const body = await readObject(request);
        if (!isIds(body.repos) || !isIds(body.accounts))
          return contract("repos and accounts must be lists of ids");
        for (const flag of [
          "assignable",
          "people",
          "granted",
          "limits",
          "judged",
        ] as const)
          if (body[flag] !== undefined && typeof body[flag] !== "boolean")
            return contract(flag + " must be a boolean");
        const viewer =
          access.opened?.iss === "api" ? TenantAuth.principalOf(access) : null;
        const chains = new Map(chainsOf(body.chains));
        if (viewer !== null) chains.set(viewer.id, viewer.chain);
        const answer = ReachOps.roles(context, body.repos, body.accounts, {
          assignable: body.assignable === true,
          people: body.people === true,
          granted: body.granted === true,
          limits: body.limits === true,
          judged: body.judged === true,
          chains,
        });
        // A front's reach read sees only what its viewer may (repo's authorize sees all).
        return json(
          viewer === null ? answer : ReachOps.rolesSeen(access, answer, viewer),
        );
      }
      case "POST /reach/teams/which": {
        // A principal (api's org routes by slug) must be inside, as for the teams list.
        if (TenantAuth.isPrincipal(access)) TenantAuth.requireInside(access);
        const body = await readObject(request);
        const { ids, slugs, opens } = body;
        const asked = isIds(ids) ? { ids } : isStrs(slugs) ? { slugs } : null;
        if (asked === null)
          return contract("slugs must be a list of slugs, or ids of ids");
        if (opens === undefined)
          return json(ReachOps.teamsWhich(context, asked));
        if (!isId(opens)) return contract("opens must be a repository");
        return json(ReachOps.teamsThatOpen(access, asked, opens));
      }
      case "POST /reach/teams/expand": {
        const body = await readObject(request);
        const after = body.after ?? 0;
        if (
          typeof after !== "number" ||
          !Number.isSafeInteger(after) ||
          after < 0
        )
          return contract("after must be an answer's next");
        if (isIds(body.ids))
          return json(ReachOps.expandTeams(context, { ids: body.ids }, after));
        if (!isStrs(body.slugs))
          return contract("slugs must be a list of slugs, or ids of ids");
        if (
          typeof body.actorId !== "number" ||
          !Number.isSafeInteger(body.actorId)
        )
          return contract("actorId must be an account id");
        return json(
          ReachOps.expandTeams(
            context,
            { slugs: body.slugs, actorId: body.actorId },
            after,
          ),
        );
      }
      case "GET /reach/teams": {
        TenantAuth.requireInsideOrAdmin(access);
        const limit = limitParam(url, PAGE);
        const slug = url.searchParams.get("slug");
        const teams =
          slug === null
            ? ReachSql.listTeams(
                context.sql,
                intParam(url, "after", 0),
                limit,
                skipParam(url),
              )
            : ReachSql.listTeamsBySlug(context.sql, slug, limit);
        const last = teams.at(-1);
        const answer: TeamsAnswer = {
          teams,
          next:
            teams.length === limit && last !== undefined ? last.teamId : null,
          total: ReachSql.selectCounts(context.sql).teams,
        };
        return json(answer);
      }
      case "POST /reach/teams": {
        const t = teamOf(await readObject(request));
        return json(await ReachOps.createTeam(access, t.slug, t.name), 201);
      }
      case "PUT /reach/teams/:teamId": {
        const t = teamOf(await readObject(request));
        return json(
          await ReachOps.putTeam(
            access,
            param(params, "teamId"),
            t.slug,
            t.name,
          ),
        );
      }
      case "DELETE /reach/teams/:teamId":
        ReachOps.removeTeam(access, param(params, "teamId"));
        return noContent();
      case "PUT /reach/teams/:teamId/members/:accountId": {
        // No body, or one without a role: a member, or the role it has.
        const body = await readOptionalObject(request);
        if (body.role !== undefined && !isTeamRole(body.role))
          return contract("role must be member or maintainer");
        const role = ReachOps.putTeamMember(
          access,
          param(params, "teamId"),
          param(params, "accountId"),
          body.role ?? null,
        );
        const answer: Reach.TeamMemberPut = { role };
        return json(answer);
      }
      case "DELETE /reach/teams/:teamId/members/:accountId":
        ReachOps.removeTeamMember(
          access,
          param(params, "teamId"),
          param(params, "accountId"),
        );
        return noContent();
      case "GET /reach/teams/:teamId/members": {
        TenantAuth.requireInsideOrAdmin(access);
        const teamId = param(params, "teamId");
        if (ReachSql.selectTeam(context.sql, teamId) === undefined)
          return notFound();
        const limit = limitParam(url, PAGE);
        // GitHub's ?role=: all (the default), member or maintainer.
        const role = oneOf(url, "role", ["all", "member", "maintainer"]);
        const members = ReachSql.listTeamMembers(
          context.sql,
          teamId,
          intParam(url, "after", 0),
          limit,
          skipParam(url),
          role === "all" ? null : role,
        );
        const last = members.at(-1)?.accountId;
        const answer: Reach.TeamMembersAnswer = {
          accountIds: members.map((m) => m.accountId),
          members,
          next: members.length === limit && last !== undefined ? last : null,
        };
        return json(answer);
      }
      case "GET /reach/teams/by-slug/:slug": {
        // Members only: anyone else gets the 404 an unknown slug gets.
        TenantAuth.requireInside(access);
        const team = ReachSql.selectTeamBySlug(context.sql, params.slug ?? "");
        if (team === undefined) return notFound();
        const account = url.searchParams.has("account")
          ? requiredIntParam(url, "account")
          : null;
        const role =
          account === null
            ? undefined
            : ReachSql.selectTeamMemberRole(context.sql, team.teamId, account);
        const answer: TeamNamedAnswer = {
          team,
          onTeam: account === null ? null : role !== undefined,
          role: role ?? null,
        };
        return json(answer);
      }
      case "PUT /reach/teams/:teamId/grants/:repoId": {
        const body = await readObject(request);
        ReachOps.putTeamGrant(
          access,
          param(params, "teamId"),
          param(params, "repoId"),
          roleOf(body.role),
        );
        return noContent();
      }
      case "DELETE /reach/teams/:teamId/grants/:repoId":
        ReachOps.removeTeamGrant(
          access,
          param(params, "teamId"),
          param(params, "repoId"),
        );
        return noContent();
      // GitHub's paths name a team by slug: the same grant, the team found by it.
      case "GET /reach/team-slugs/:slug/grants/:repoId":
        return json(
          ReachOps.teamGrantBySlug(
            access,
            params["slug"] ?? "",
            param(params, "repoId"),
          ),
        );
      case "PUT /reach/team-slugs/:slug/grants/:repoId": {
        const body = await readObject(request);
        const team = ReachOps.teamBySlug(context, params["slug"] ?? "");
        ReachOps.putTeamGrant(
          access,
          team.teamId,
          param(params, "repoId"),
          roleOf(body.role),
        );
        return noContent();
      }
      case "DELETE /reach/team-slugs/:slug/grants/:repoId": {
        const team = ReachOps.teamBySlug(context, params["slug"] ?? "");
        ReachOps.removeTeamGrant(access, team.teamId, param(params, "repoId"));
        return noContent();
      }
      case "GET /reach/team-slugs/:slug/repos": {
        // Members only: anyone else gets the 404 an unknown slug gets.
        TenantAuth.requireInside(access);
        const team = ReachSql.selectTeamBySlug(context.sql, params.slug ?? "");
        if (team === undefined) return notFound();
        const limit = limitParam(url, PAGE);
        const repos = ReachSql.teamRepos(
          context.sql,
          team.teamId,
          intParam(url, "after", 0),
          limit,
          skipParam(url),
        );
        const last = repos.at(-1);
        const answer: TeamReposAnswer = {
          repos,
          next:
            repos.length === limit && last !== undefined ? last.repoId : null,
        };
        return json(answer);
      }
      case "GET /reach/repos/:repoId/teams": {
        const repoId = param(params, "repoId");
        // Its maintainers read which teams it has (they manage its people's page), as admins do; and
        // a site administrator's, of a deleted one too (ReachOps.grants).
        const siteAdmin = TenantAuth.isSiteAdmin(access);
        if (
          !(siteAdmin && deletedParam(url)) &&
          DirectorySql.selectRepo(context.sql, repoId) === undefined
        )
          return notFound();
        if (!siteAdmin) TenantAuth.requireRepoMaintainer(access, repoId);
        const limit = limitParam(url, PAGE);
        const teams = ReachSql.repoTeams(
          context.sql,
          repoId,
          intParam(url, "after", 0),
          limit,
          skipParam(url),
        );
        const last = teams.at(-1);
        const answer: RepoTeamsAnswer = {
          teams,
          next:
            teams.length === limit && last !== undefined ? last.teamId : null,
        };
        return json(answer);
      }
      case "GET /reach/repos/:repoId/grants":
        return json(
          ReachOps.grants(
            access,
            param(params, "repoId"),
            intParam(url, "after", 0),
            limitParam(url, PAGE),
            deletedParam(url),
          ),
        );
      case "GET /reach/repos/:repoId/returning":
        return json(
          await ReturningOps.returning(access, param(params, "repoId")),
        );
      case "GET /reach/repos/:repoId/shut-out":
        return json(
          ReachOps.shutOutOf(
            access,
            param(params, "repoId"),
            intParam(url, "after", 0),
            limitParam(url, PAGE),
            deletedParam(url),
          ),
        );
      case "GET /reach/waiting":
        return json(
          WaitingListOps.waiting(
            access,
            {
              repoId: requiredIntParam(url, "repoId"),
              after: intParam(url, "after", 0),
              limit: limitParam(url, PAGE),
              deleted: deletedParam(url),
            },
            now,
          ),
        );
      case "GET /reach/repos/:repoId/made":
        return json(ReachOps.madeBy(context, param(params, "repoId")));
      case "GET /reach/repos/:repoId/makers":
        return json(
          WaitingListOps.makers(
            access,
            param(params, "repoId"),
            deletedParam(url),
          ),
        );
      case "POST /reach/access/:repoId": {
        const repoId = param(params, "repoId");
        const body = await readObject(request);
        const grants = bulkGrantsOf(body.grants);
        if (grants === undefined)
          return contract("grants must be a list of {id, role: write or read}");
        await ReachOps.bulkAccess(access, repoId, grants);
        return noContent();
      }
      case "POST /reach/named": {
        const { repos, role, agentId, making, checkFor } =
          await readObject(request);
        if (repos !== "all" && !isIds(repos))
          return contract('repos must be "all" or a list of ids');
        if (agentId !== null && !isIds([agentId]))
          return contract("agentId must be an agent's id or null");
        if (typeof making !== "boolean")
          return contract("making must be true or false");
        if (checkFor !== undefined && !isIds([checkFor]))
          return contract("checkFor must be an agent's id");
        return json(
          await ReachOps.giveNamed(access, {
            repos: repos === "all" ? repos : [...new Set(repos)],
            role: roleOf(role),
            agentId: typeof agentId === "number" ? agentId : null,
            making,
            checkFor: typeof checkFor === "number" ? checkFor : undefined,
          }),
        );
      }
      case "GET /reach/writers-bring":
        return json(ReachOps.writersBring(access));
      case "PUT /reach/writers-bring": {
        const { allowed } = await readObject(request);
        if (typeof allowed !== "boolean")
          return contract("allowed must be true or false");
        return json(ReachOps.putWritersBring(access, allowed));
      }
      case "PUT /reach/access/:repoId/:accountId": {
        const body = await readObject(request);
        const personId = programPerson(access.opened);
        if (personId !== undefined)
          return json(
            await ReachOps.putAccessByProgram(
              access,
              param(params, "repoId"),
              param(params, "accountId"),
              { personId, cause: programCause(body.cause, personId) },
            ),
          );
        const grant: GrantPut = await ReachOps.putAccess(
          access,
          param(params, "repoId"),
          param(params, "accountId"),
          {
            role: roleOf(body.role),
            refs: ifGiven(body.refs, refsOf),
            paths: ifGiven(body.paths, pathsOf),
            was: ifGiven(body.was, grantSeen),
          },
        );
        return json(grant);
      }
      case "PUT /reach/by-admin/base": {
        const body = await readObject(request);
        if (body.base !== null && !isRole(body.base))
          return contract("base must be a repository role or null");
        ReachOps.putBaseByAdmin(access, body.base);
        return noContent();
      }
      case "PUT /reach/by-admin/access/:repoId/:accountId": {
        const body = await readObject(request);
        await ReachOps.putAccessByAdmin(
          access,
          param(params, "repoId"),
          param(params, "accountId"),
          {
            role: roleOf(body.role),
            ...bothLimits(body),
          },
        );
        return noContent();
      }
      case "DELETE /reach/access/:repoId/:accountId": {
        const home = await ReachOps.removeAccess(
          access,
          param(params, "repoId"),
          param(params, "accountId"),
        );
        // The grantee's home hears it before this answers (one call; the queue retries a failure).
        if (home !== null) await ViewsOps.deliver(access.context, home);
        return noContent();
      }
      case "POST /reach/agents/:accountId/like": {
        const body = await readObject(request);
        return json(
          AccessSetOps.copyLike(
            access.context,
            param(params, "accountId"),
            likeBodyOf(body),
            Date.now(),
          ),
        );
      }
      case "POST /reach/agents/:accountId/within": {
        const { scopes, repos } = await readObject(request);
        if (!isScopes(scopes) || (repos !== "all" && !isIds(repos)))
          return contract("scopes and repos must be a token's");
        return json(
          ReachOps.agentWithin(access.context, param(params, "accountId"), {
            scopes,
            repos,
          }),
        );
      }
      case "POST /reach/agents/:accountId/path": {
        const { path } = await readObject(request);
        AccessSetOps.moveTo(
          access.context,
          param(params, "accountId"),
          creatorPathOf(path),
          Date.now(),
        );
        return noContent();
      }
      case "GET /reach/agents/:accountId/all":
        return json(ReachOps.agentAll(access, param(params, "accountId")));
      case "PUT /reach/agents/:accountId/all": {
        const body = await readObject(request);
        return json(
          await ReachOps.putAgentAll(
            access,
            param(params, "accountId"),
            roleOf(body.role),
          ),
        );
      }
      case "DELETE /reach/agents/:accountId/all":
        await ReachOps.removeAgentAll(access, param(params, "accountId"));
        return noContent();
      case "GET /reach/agents/:accountId/all/losing":
        return json(
          await ReachOps.losing(
            access,
            param(params, "accountId"),
            url.searchParams.get("after"),
          ),
        );
      case "GET /reach/everywhere":
        return json(
          ReachOps.everywhere(
            access,
            url.searchParams.get("after"),
            limitParam(url, ReachOps.EVERYWHERE_PAGE),
            url.searchParams.get("working") === "1",
          ),
        );
      case "GET /reach/approvers":
        return json(
          ReachOps.approvers(
            context,
            requiredIntParam(url, "repoId"),
            url.searchParams.has("except")
              ? requiredIntParam(url, "except")
              : null,
            url.searchParams.has("owner")
              ? requiredIntParam(url, "owner")
              : undefined,
          ),
        );
      case "GET /reach/assignable":
        return json(
          ReachOps.assignable(
            access,
            requiredIntParam(url, "repoId"),
            url.searchParams.get("reviews") === "1",
          ),
        );
      case "GET /reach/people": {
        const answer: PeopleAnswer = await ReachOps.people(access, {
          repoId: requiredIntParam(url, "repoId"),
          affiliation: oneOf(url, "affiliation", ["all", "direct", "outside"]),
          after: url.searchParams.get("after"),
          limit: limitParam(url, PAGE),
          skip: skipParam(url),
        });
        return json(answer);
      }
      case "GET /reach/people/by-role": {
        const role = url.searchParams.get("role");
        const answer: PeopleByRoleAnswer = await ReachOps.peopleByRole(access, {
          repoId: requiredIntParam(url, "repoId"),
          role:
            role === null
              ? undefined
              : role === "none"
                ? null
                : oneOf<Role>(url, "role", [
                    "admin",
                    "maintain",
                    "write",
                    "triage",
                    "read",
                  ]),
          find: findParam(url),
          everywhere: url.searchParams.get("everywhere") === "1",
          ref: url.searchParams.get("ref") ?? undefined,
          writesRef: url.searchParams.get("writesRef") === "1",
          after: url.searchParams.get("after"),
          limit: limitParam(url, PAGE),
        });
        return json(answer);
      }
      case "GET /reach/users":
        return json(
          ReachOps.users(access, {
            after: url.searchParams.get("after"),
            limit: limitParam(url, PAGE),
          }),
        );
      case "GET /reach/invitations":
        // Absent: every kind.
        const kind = url.searchParams.has("kind")
          ? oneOf(url, "kind", ["org", "repo"])
          : null;
        const repoId = intParam(url, "repoId", 0);
        const answer: InvitationsAnswer = await ReachOps.invitations(
          access,
          {
            ...(kind === null ? {} : { kind }),
            ...(repoId === 0 ? {} : { repoId }),
          },
          now,
        );
        return json(answer);
      case "POST /reach/invitations":
        return json(
          await ReachOps.invite(
            access,
            invitationOf(await readObject(request)),
            now,
          ),
          201,
        );
      case "DELETE /reach/invitations/:inviteId":
        await ReachOps.removeInvitation(access, param(params, "inviteId"));
        return noContent();
      case "POST /reach/invitations/:inviteId/accept": {
        const member = await ReachOps.accept(
          access,
          param(params, "inviteId"),
          now,
        );
        return member === null ? noContent() : json(member);
      }
      default:
        return notFound();
    }
  }

  /** A home's sources, and what other Tenants send it. */
  async views(
    access: Tenant.ContextAccess,
    key: string,
    params: Readonly<Record<string, string>>,
    request: Request,
  ): Promise<Response> {
    const context = access.context;
    switch (key) {
      case "POST /views/receive":
        return json(
          ViewsOps.receive(context, receiveOf(await readObject(request))),
        );
      case "GET /views/invitations": {
        // The principal's own, or with ?accountId= an agent's homed here, to whoever answers for
        // it (its person, an owner of its organization); anyone else gets the 404 of no such list.
        // A person's own, at their home, holds their agents' too: they answer for them, as
        // GitHub's list holds what its reader may accept.
        const url = new URL(request.url);
        const p = TenantAuth.principalOf(access);
        const asked = url.searchParams.has("accountId")
          ? requiredIntParam(url, "accountId")
          : p.id;
        if (asked !== p.id && !(await ReachOps.answersFor(access, p, asked)))
          return notFound();
        const theirHome =
          asked === p.id &&
          p.kind === "user" &&
          context.entity.kind === "User" &&
          context.entity.tenantId === p.id;
        return json(
          await ViewsOps.receivedFromOthers(
            context,
            theirHome ? null : asked,
            url.searchParams.get("cursor"),
            Date.now(),
          ),
        );
      }
      case "GET /views/repos": {
        const url = new URL(request.url);
        return json(
          ViewsOps.agentRepos(access, {
            accountId: requiredIntParam(url, "accountId"),
            after: url.searchParams.get("after"),
            limit: limitParam(url, PAGE),
          }),
        );
      }
      case "GET /views/writes": {
        const { searchParams } = new URL(request.url);
        const among = (searchParams.get("among") ?? "")
          .split(",")
          .filter((id) => id !== "")
          .map(Number);
        if (
          among.length > Views.WRITES_AMONG ||
          !among.every((id) => Number.isSafeInteger(id) && id > 0)
        )
          contract("among is repositories' ids");
        // The agent the claim is for, and no other.
        return json(
          ViewsOps.agentWrites(
            context,
            TenantAuth.claimedAgentId(access),
            among,
          ),
        );
      }
      case "GET /views/public":
        return json(
          ViewsOps.publicWorked(
            context,
            requiredIntParam(new URL(request.url), "accountId"),
          ),
        );
      case "GET /views/activity": {
        const url = new URL(request.url);
        return json(
          ViewsOps.activity(
            access,
            {
              accountId: requiredIntParam(url, "accountId"),
              kinds: optionalKinds(url) ?? [],
              cursor: url.searchParams.get("cursor"),
              limit: limitParam(url, PAGE),
            },
            Date.now(),
          ),
        );
      }
      case "GET /views/held":
        return TenantAuth.removedId(access) === context.entity.tenantId &&
          context.entity.kind === "User"
          ? json(ViewsOps.held(context, Date.now()))
          : notFound();
      case "GET /views/needs":
        return json(
          NeedsOps.told(context.sql, TenantAuth.principalOf(access).id),
        );
      case "GET /views/sources":
        return json(
          ViewsOps.sources(context, TenantAuth.principalOf(access).id),
        );
      case "PUT /views/sources/:sourceId": {
        const body = await readObject(request);
        if (!isStr(body.sig) || !isInt(body.epoch) || body.epoch < 0)
          return contract("sig must be a string and epoch an integer");
        const done = ViewsSql.setSignature(
          context.sql,
          TenantAuth.principalOf(access).id,
          param(params, "sourceId"),
          { sig: body.sig, epoch: body.epoch },
        );
        return done ? noContent() : notFound();
      }
      default:
        return notYet();
    }
  }

  /** What an agent said, was told and pushed, one list (timeline-ops.ts). */
  async timeline(
    access: Tenant.ContextAccess,
    key: string,
    url: URL,
    request: Request,
  ): Promise<Response> {
    if (key === "POST /timeline/messages")
      return json(
        TimelineOps.record(
          access.context,
          TimelineOps.parseRecord(await readObject(request)),
        ),
      );
    if (key === "POST /timeline/answers") {
      TimelineOps.keepAnswer(
        access.context,
        TenantAuth.claimedAgentId(access),
        TimelineOps.parseAnswered(await readObject(request)),
      );
      return noContent();
    }
    const id = (name: string): number | null =>
      url.searchParams.has(name) ? requiredIntParam(url, name) : null;
    const agentId = id("accountId");
    const creatorId = id("creatorId");
    const all = url.searchParams.get("all") === "1";
    const set = url.searchParams.get("agentIds");
    const agentIds =
      set === null
        ? null
        : set.split(",").map((v) => {
            const n = Number(v);
            return Number.isSafeInteger(n) && n > 0
              ? n
              : contract("agentIds are ids");
          });
    if (
      [agentId !== null, creatorId !== null, all, agentIds !== null].filter(
        Boolean,
      ).length !== 1
    )
      return contract("accountId, creatorId, agentIds or all=1, one of them");
    const kinds = (url.searchParams.get("kinds") ?? "")
      .split(",")
      .filter((k) => k !== "");
    const known = kinds.filter((k): k is Timeline.Kind =>
      Timeline.KINDS.some((t) => t === k),
    );
    if (known.length !== kinds.length)
      return contract("kinds are " + Timeline.KINDS.join(", "));
    const what = (url.searchParams.get("what") ?? "")
      .split(",")
      .filter((w) => w !== "");
    if (what.length > 8 || what.some((w) => !/^[a-z][a-z-]{0,31}$/.test(w)))
      return contract("what is up to 8 comma-separated act kinds");
    const told = url.searchParams.get("told");
    if (told !== null && told !== "steering")
      return contract("told is steering, or not given");
    return json(
      TimelineOps.list(
        access,
        {
          of:
            agentId !== null
              ? { kind: "agent", accountId: agentId }
              : creatorId !== null
                ? { kind: "creator", accountId: creatorId }
                : agentIds !== null
                  ? { kind: "agents", accountIds: agentIds }
                  : { kind: "all" },
          with: id("with"),
          kinds: known,
          what,
          steering: told === "steering",
          before: url.searchParams.get("before"),
          limit: limitParam(url, Timeline.MAX_PAGE),
        },
        Date.now(),
      ),
    );
  }

  /** What the agents homed here say they're on. */
  async status(
    access: Tenant.ContextAccess,
    key: string,
    url: URL,
    params: Readonly<Record<string, string>>,
    request: Request,
  ): Promise<Response> {
    const idParam = (name: string): number | null =>
      url.searchParams.has(name) ? requiredIntParam(url, name) : null;
    switch (key) {
      case "POST /statuses": {
        const def = StatusOps.parseBody(await readObject(request));
        return json(await StatusOps.say(access, def, Date.now()), 201);
      }
      case "GET /statuses": {
        const agentId = idParam("accountId");
        const creatorId = idParam("creatorId");
        if (agentId !== null && creatorId !== null)
          return contract("accountId or creatorId, not both");
        const of: Status.Of =
          agentId !== null
            ? { kind: "agent", accountId: agentId }
            : creatorId !== null
              ? { kind: "creator", accountId: creatorId }
              : { kind: "all" };
        return json(
          StatusOps.list(access, {
            of,
            before: idParam("before"),
            limit: limitParam(url, Status.MAX_PAGE),
          }),
        );
      }
      case "GET /statuses/shown":
        return json(StatusShownOps.shown(access.context, Date.now()));
      case "GET /statuses/:id":
        return json(StatusOps.get(access, param(params, "id")));
      case "DELETE /statuses/:id": {
        const id = param(params, "id");
        if (access.opened?.iss === "repo")
          await StatusOps.removeFrom(access.context, id, {
            repoId: requiredIntParam(url, "repoId"),
            by: requiredIntParam(url, "by"),
            at: requiredIntParam(url, "at"),
          });
        else await StatusOps.remove(access, id, Date.now());
        return noContent();
      }
      case "GET /statuses/around":
        return json(StatusAroundOps.around(access));
      case "GET /statuses/since":
        return json(StatusAroundOps.since(access, Date.now()));
      case "GET /statuses/beside":
        return json(
          StatusAroundOps.beside(
            access,
            idParam("before"),
            limitParam(url, Status.MAX_PAGE),
          ),
        );
      case "GET /statuses/latest":
        return json(
          StatusOps.latest(
            access,
            {
              creatorId: idParam("creatorId"),
              repoId: idParam("repoId"),
              after: url.searchParams.get("after"),
              limit: limitParam(url, Status.MAX_PAGE),
            },
            Date.now(),
          ),
        );
      case "GET /statuses/newest":
        return json(
          await StatusOps.newest(
            access,
            requiredIntParam(url, "accountId"),
            Date.now(),
          ),
        );
      case "GET /statuses/inside":
        return json({ inside: StatusOps.inside(access) });
      case "PUT /user-status": {
        const def = StatusOps.parseUserBody(await readObject(request));
        return json(await StatusOps.changeUser(access, def, Date.now()));
      }
      case "DELETE /user-status":
        StatusOps.clearUser(access, Date.now());
        return noContent();
      default:
        return notFound();
    }
  }

  /** The feed's reads, and the fed-views pull. */
  async feed(
    access: Tenant.ContextAccess,
    key: string,
    url: URL,
  ): Promise<Response> {
    const context = access.context;
    switch (key) {
      case "GET /feed/pull":
      case "GET /feed/wikis": {
        // A search across wikis is a route of its own, held to its own rows (tenant-routes.ts).
        const kind =
          key === "GET /feed/wikis"
            ? "wikis"
            : oneOf(url, "kind", [
                "events",
                "repos",
                "reviews",
                "waiting",
                "search",
              ]);
        const reviews = kind === "reviews" || kind === "waiting";
        const filter = oneOf(url, "filter", ["all", "involved", "authored"]);
        const state = oneOf(url, "state", ["open", "closed", "all"]);
        return json(
          await FeedOps.pull(context, TenantAuth.readerOf(access), {
            kind,
            cursor: cursorParam(url),
            ...(kind === "repos"
              ? {
                  order: repoOrderOf(url),
                  repos: DirectoryNarrow.reposNarrowOf(url.searchParams),
                }
              : {}),
            limit: limitParam(
              url,
              kind === "repos"
                ? PAGE_LIMIT + MAX_MERGED_SKIP
                : kind === "events"
                  ? Feed.EVENTS_PAGE_DEEP
                  : PAGE_LIMIT,
            ),
            filter: reviews ? filter : null,
            state: reviews ? state : null,
            after: kind === "events" ? optionalSeq(url, "after") : null,
            q:
              kind === "search" || kind === "wikis"
                ? (optionalQuery(url) ?? "")
                : reviews
                  ? optionalQuery(url)
                  : null,
            reviewKind: reviews ? optionalKind(url, "reviewKind") : null,
            repoId:
              kind === "events" || reviews ? optionalId(url, "repoId") : null,
            actorId: kind === "events" ? optionalId(url, "actorId") : null,
            kinds: kind === "events" ? optionalKinds(url) : undefined,
            narrow: reviews ? ReviewsNarrow.narrowOf(url.searchParams) : null,
            ...(kind === "search"
              ? { search: DirectoryNarrow.searchNarrowOf(url.searchParams) }
              : {}),
            ...(kind === "wikis"
              ? { wikis: WikiTextQuery.narrowOf(url.searchParams) }
              : {}),
          }),
        );
      }
      case "GET /feed/events":
        return json(
          FeedOps.events(context, TenantAuth.readerOf(access), {
            cursor: cursorParam(url),
            limit: limitParam(url, PAGE_LIMIT),
            actorId: optionalId(url, "actorId"),
            repoId: optionalId(url, "repoId"),
          }),
        );
      case "GET /feed/head":
        // When the Tenant last acted: repo's merge, or someone inside it, never a stranger.
        if (TenantAuth.isPrincipal(access)) TenantAuth.requireInside(access);
        return json(FeedOps.head(context));
      case "GET /feed/agents/now": {
        // Not the whole feed (counts, repositories): only where each stands, as its statuses say.
        const ids = agentIdsOf(url);
        if (ids === null) contract("ids is required");
        const reader = TenantAuth.actsAsPrincipal(access)
          ? TenantAuth.principalOf(access).id
          : null;
        const words =
          reader === null || StatusOps.lacksForWords(access).length === 0;
        const agents: Feed.AgentsNowAnswer["agents"][number][] = [];
        const refused: number[] = [];
        const teamWorksOf = ListingOps.teamsLooked(context.sql);
        for (const agentId of ids) {
          try {
            StatusOps.requireAgent(access, agentId);
          } catch (error) {
            if (!(error instanceof HttpError) || error.status !== 404)
              throw error;
            refused.push(agentId);
            continue;
          }
          agents.push(
            FeedOps.agentNow(context, agentId, reader, words, teamWorksOf),
          );
        }
        const needing = url.searchParams.get("needing");
        if (needing === null || reader === null || !words)
          return json({ agents, refused } satisfies Feed.AgentsNowAnswer);
        return json({
          agents,
          refused,
          needing: FeedOps.needing(
            context,
            reader,
            needing === "all" ? null : (optionalId(url, "needing") ?? null),
            (id) => ListingOps.readsStatus(access, id),
          ),
        } satisfies Feed.AgentsNowAnswer);
      }
      case "GET /feed/agents":
        // Read-only, so whoever reads the Tenant's people reads it: an org's members too.
        TenantAuth.requireInside(access);
        return json(
          FeedOps.agents(
            context,
            agentIdsOf(url),
            (id) => ListingOps.readsStatus(access, id),
            // What each may do is for whoever may change it, not for every member.
            TenantAuth.actsAsPrincipal(access) &&
              TenantAuth.isOwner(access, TenantAuth.principalOf(access)),
          ),
        );
      default:
        return notYet();
    }
  }

  /** The keys a person or an organization keeps for their agents, and an agent's passing one on. */
  private async accountKeys(
    access: Tenant.ContextAccess,
    key: string,
    params: Readonly<Record<string, string>>,
    url: URL,
    request: Request,
  ): Promise<Response> {
    const named = params["key"] ?? "";
    switch (key) {
      case "GET /account-keys":
        return json(await AccountKeysOps.list(access));
      case "POST /account-keys":
        return json(
          await AccountKeysOps.save(
            access,
            KeysParse.readAccountSave(await readObject(request)),
          ),
          201,
        );
      case "GET /account-keys/asks":
        return json(await AccountAsksOps.list(access));
      case "POST /account-keys/asks": {
        const body = await readObject(request);
        return json(
          await AccountAsksOps.ask(access, {
            ...KeysParse.readAsk(body),
            workRepoId: KeysParse.readWorkRepo(body),
          }),
          201,
        );
      }
      case "GET /account-keys/asks/:id":
        return json(await AccountAsksOps.view(access, param(params, "id")));
      case "PUT /account-keys/asks/:id":
        return json(
          await AccountAsksOps.answer(
            access,
            param(params, "id"),
            KeysParse.readAnswer(await readObject(request)),
          ),
        );
      case "DELETE /account-keys/asks/:id":
        await AccountAsksOps.decline(
          access,
          param(params, "id"),
          KeysParse.readDecline(await readOptionalObject(request)),
        );
        return noContent();
      case "POST /account-keys/take":
        await AccountKeysOps.takeUses(
          access,
          KeysParse.readTake(await readObject(request)),
        );
        return noContent();
      case "GET /account-keys/:key":
        return json(await AccountKeysOps.view(access, named));
      case "GET /account-keys/:key/uses":
        return json(
          await AccountKeysOps.used(
            access,
            named,
            url.searchParams.get("after"),
          ),
        );
      case "GET /names-kept":
        return json(
          await NamesKeptOps.list(
            access,
            url.searchParams.get("find") ?? "",
            url.searchParams.get("after"),
          ),
        );
      case "GET /account-keys/names/:name":
        return json(
          await NamesKeptOps.places(
            access,
            params["name"] ?? "",
            url.searchParams.get("except"),
          ),
        );
      case "PUT /account-keys/:key":
        return json(
          await AccountKeysOps.change(access, named, await readObject(request)),
        );
      case "DELETE /account-keys/:key":
        await AccountKeysOps.remove(access, named);
        return noContent();
      case "PUT /account-keys/:key/agents/:agentId":
        return json(
          await AccountKeysOps.give(
            access,
            named,
            param(params, "agentId"),
            KeysParse.readGive(await readObject(request)),
          ),
        );
      case "DELETE /account-keys/:key/agents/:agentId":
        await AccountKeysOps.takeAway(access, named, param(params, "agentId"));
        return noContent();
      case "PUT /account-keys/:key/repositories/:repoId":
        return json(
          await AccountKeysOps.giveRepo(
            access,
            named,
            param(params, "repoId"),
            KeysParse.readGiveRepo(await readObject(request)),
          ),
        );
      case "DELETE /account-keys/:key/repositories/:repoId":
        await AccountKeysOps.takeRepo(access, named, param(params, "repoId"));
        return noContent();
      case "PUT /account-keys/passed/:name/agents/:agentId": {
        const body = await readObject(request);
        const { ownerId, until } = KeysParse.readGive(body);
        await AccountKeysOps.pass(
          access,
          params["name"] ?? "",
          param(params, "agentId"),
          { scope: scopeIn(body["scope"]), ownerId, until },
        );
        return noContent();
      }
      case "DELETE /account-keys/passed/:name/agents/:agentId":
        await AccountKeysOps.takeBack(
          access,
          params["name"] ?? "",
          param(params, "agentId"),
          scopeIn(url.searchParams.get("scope")),
        );
        return noContent();
      default:
        return notFound();
    }
  }

  private async orgCodespaces(
    access: Tenant.ContextAccess,
    key: string,
    params: Readonly<Record<string, string>>,
    url: URL,
    request: Request,
  ): Promise<Response> {
    switch (key) {
      case "GET /codespaces/use":
        return json(
          await OrgCodespacesOps.use(access, requiredIntParam(url, "repoId")),
        );
      case "GET /codespaces/use/here":
        return json(
          OrgCodespacesOps.useOriginal(access, requiredIntParam(url, "repoId")),
        );
      case "GET /codespaces/access":
        return json(
          OrgCodespacesOps.read(
            access,
            intParam(url, "after", 0),
            limitParam(url, PAGE),
          ),
        );
      case "PUT /codespaces/access": {
        const { visibility, chosen, also } = await readObject(request);
        if (!OrgCodespaces.isVisibility(visibility))
          return contract(
            "visibility must be one of " +
              OrgCodespaces.VISIBILITIES.join(", "),
          );
        OrgCodespacesOps.set(access, {
          visibility,
          chosen: chosen === undefined ? undefined : namedOf(chosen),
          also: also === undefined ? undefined : namedOf(also),
        });
        return noContent();
      }
      case "GET /codespaces/list": {
        const cursor = cursorParam(url);
        const after =
          cursor === null ? null : OrgCodespacesList.parseCursor(cursor);
        if (after === undefined)
          return contract("cursor must be the page before's `next`");
        return json(
          OrgCodespacesListOps.list(access, {
            accountId: url.searchParams.has("accountId")
              ? requiredIntParam(url, "accountId")
              : null,
            after,
            limit: limitParam(url, PAGE),
          }),
        );
      }
      case "PUT /codespaces/list/:accountId/:codespaceId": {
        const is = OrgCodespacesList.parseTold(await readObject(request));
        if (is === undefined) return contract("not what a codespace is");
        OrgCodespacesListOps.told(
          access,
          param(params, "accountId"),
          params["codespaceId"] ?? "",
          is,
        );
        return noContent();
      }
      case "DELETE /codespaces/list/:accountId/:codespaceId":
        OrgCodespacesListOps.gone(
          access,
          param(params, "accountId"),
          params["codespaceId"] ?? "",
        );
        return noContent();
      case "POST /codespaces/list/:id/stop": {
        const { accountId } = await readObject(request);
        if (typeof accountId !== "number")
          return contract("accountId must be a person's id");
        return json(
          await OrgCodespacesListOps.stop(
            access,
            param(params, "id"),
            accountId,
          ),
        );
      }
      default: {
        const { ids } = await readObject(request);
        OrgCodespacesOps.change(
          access,
          request.method === "POST" ? "add" : "remove",
          namedOf(ids),
        );
        return noContent();
      }
    }
  }

  /** Blocking a person (githost#363): the account itself, or the organization's owners. */
  blocks(
    access: Tenant.ContextAccess,
    key: string,
    params: Readonly<Record<string, string>>,
  ): Response {
    switch (key) {
      case "GET /blocks":
        return json(BlocksOps.list(access));
      case "GET /blocks/:accountId":
        return json(BlocksOps.one(access, param(params, "accountId")));
      case "PUT /blocks/:accountId":
        BlocksOps.put(access, param(params, "accountId"));
        return noContent();
      case "DELETE /blocks/:accountId":
        BlocksOps.remove(access, param(params, "accountId"));
        return noContent();
      default:
        return notFound();
    }
  }

  async issueTypes(
    access: Tenant.ContextAccess,
    key: string,
    params: Readonly<Record<string, string>>,
    request: Request,
  ): Promise<Response> {
    switch (key) {
      case "GET /issue-types":
        return json(IssueTypesOps.list(access.context));
      case "POST /issue-types":
        return json(
          IssueTypesOps.create(access, issueTypeOf(await readObject(request))),
          201,
        );
      case "PUT /issue-types/:typeId":
        return json(
          IssueTypesOps.replace(
            access,
            param(params, "typeId"),
            issueTypeOf(await readObject(request)),
          ),
        );
      case "DELETE /issue-types/:typeId":
        IssueTypesOps.remove(access, param(params, "typeId"));
        return noContent();
      default:
        return notFound();
    }
  }

  async places(
    access: Tenant.ContextAccess,
    key: string,
    request: Request,
  ): Promise<Response> {
    const { sql, storage } = access.context;
    const now = Date.now();
    /** Tell the repositories waiting; a session asks by itself every minute. */
    const tell = (kind: Places.Kind, holders: readonly string[]): void => {
      if (kind !== "job") return;
      for (const holder of holders)
        QueueSql.enqueue(
          sql,
          { type: "places/free", repoId: Number(holder) },
          { priority: Queue.PRIORITY_BACKGROUND },
        );
    };
    switch (key) {
      case "POST /places": {
        const body = placesAskOf(await readObject(request));
        if (body.kind === "job" && !/^[1-9]\d{0,15}$/.test(body.holder))
          return contract("a job's holder is its repository's id");
        return json(
          storage.transactionSync(() => {
            // At a limit for the month no job starts on a cloud machine, and none waits to: what it
            // holds goes on. A job on somebody's own computer never asks.
            const refused =
              body.kind === "job" && body.wants.length > 0
                ? MachineTimeActor.refusedNow(access.context, now, "job")
                : null;
            const r = PlacesOps.ask(
              sql,
              refused === null ? body : { ...body, wants: [] },
              now,
            );
            tell(body.kind, r.tell);
            // A cloud machine counts while it holds its place: those whose places went count no more.
            if (body.kind === "session")
              MachineTimeActor.released(access.context, r.gone, r.more, now);
            else if (r.more) PlacesActor.queueLapsed(sql);
            if (body.machine !== undefined) {
              const starts = r.answer.granted.includes(body.holder);
              if (starts || body.holds.includes(body.holder))
                MachineTimeOps.hold(
                  sql,
                  body.holder,
                  body.machine,
                  starts,
                  now,
                );
              const rates = MachineTimeOps.ratesOf(this.env.MACHINE_RATES);
              // Every running machine asks here every few minutes, so 80% and the limit are seen here.
              MachineTimeActor.queueNotice(sql, rates, now);
              return {
                ...r.answer,
                limitedAt: MachineTimeOps.limitedAt(sql, rates, now),
              };
            }
            return refused === null ? r.answer : { ...r.answer, refused };
          }),
        );
      }
      case "PUT /places": {
        const body = placesSetOf(await readObject(request));
        return json(
          storage.transactionSync(() => {
            tell(body.kind, PlacesOps.set(sql, body, now));
            return PlacesOps.state(sql, now);
          }),
        );
      }
      case "GET /places":
        if (!isService(access.opened)) TenantAuth.requireOwner(access, "read");
        return json(storage.transactionSync(() => PlacesOps.state(sql, now)));
      default:
        return notFound();
    }
  }

  /** What an agent used besides model calls: told by a finished run, and read by its Account. */
  async agentTime(
    access: Tenant.ContextAccess,
    key: string,
    params: Readonly<Record<string, string>>,
    request: Request,
  ): Promise<Response> {
    const { sql, storage } = access.context;
    const agentId = param(params, "agentId");
    if (key === "GET /usage/agents/:agentId/time") {
      const asked = new URL(request.url).searchParams;
      const over = asked.get("over");
      if (over !== "budget" && over !== "self")
        return contract("over must be budget or self");
      const now = Date.now();
      const since = asked.get("spent_since");
      return json({
        ...AgentTimeOps.read(sql, agentId, over, now),
        ...(since === null
          ? {}
          : {
              below: SpentOps.belowSince(
                sql,
                agentId,
                SpentOps.sinceOf(since, now),
              ),
            }),
      });
    }
    const { chargeKey, seconds } = await readObject(request);
    if (!isStr(chargeKey) || !isInt(seconds) || seconds < 0)
      return contract("an agent's ci takes {chargeKey, seconds}");
    storage.transactionSync(() =>
      AgentTimeOps.addCi(sql, agentId, { chargeKey, seconds }, Date.now()),
    );
    return noContent();
  }

  async usage(
    access: Tenant.ContextAccess,
    key: string,
    request: Request,
  ): Promise<Response> {
    const sql = access.context.sql;
    const storage = access.context.storage;
    const now = Date.now();
    const rates = () => MachineTimeOps.ratesOf(this.env.MACHINE_RATES);
    /** What runs now, once the machines whose places ran out are taken out. In a transaction. */
    const lapsed = () => MachineTimeActor.lapse(access.context, now);
    switch (key) {
      case "POST /usage/reserve": {
        const body = reserveOf(await readObject(request));
        if (
          body.creator !== undefined &&
          !ReachOps.mayCreate(access.context, body.creator)
        )
          throw new HttpError({
            status: 403,
            type: "forbidden",
            message: "You can't create repositories under this account",
          });
        if (body.agent !== undefined)
          ReachOps.requireMayMake(access.context, body.agent);
        if (body.judge === true)
          return json({ reservationId: "", bytes: 0, warnings: [] });
        return json(
          storage.transactionSync(() => {
            UsageOps.prune(sql, now);
            // The largest repositories, named, for an over-limit refusal's advice. One deleted and
            // not yet gone has left the listing, and goes for good by its id.
            const largest = (): UsageOps.LargestRepo[] =>
              UsageOps.largestRepos(sql).map((r) => ({
                name:
                  DirectorySql.selectRepo(sql, r.repoId)?.name ??
                  "deleted repository " + String(r.repoId),
                bytes: r.bytes,
              }));
            const held = UsageOps.reserve(sql, body, largest, now);
            if (body.agent !== undefined)
              ReachOps.placeMade(access.context, body.agent, body.repoId, now);
            return held;
          }),
        );
      }
      case "POST /usage/settle": {
        const body = settleOf(await readObject(request));
        // A crossing of 80% or 100% of the plan's storage is queued with the change that made it.
        storage.transactionSync(() => {
          UsageActor.enqueueCrossing(sql, UsageOps.settle(sql, body, now), now);
        });
        return noContent();
      }
      case "POST /usage/images": {
        const body = imagesOf(await readObject(request));
        // Its crossing is queued with it, as a settle's is.
        storage.transactionSync(() => {
          UsageActor.enqueueCrossing(sql, UsageOps.countImages(sql, body), now);
        });
        return noContent();
      }
      case "POST /usage/ci/admit": {
        const body = await readObject(request);
        if (!isInt(body.repoId)) return contract("admit takes {repoId}");
        if (access.context.entity.deletion !== undefined) throw orgDeleted();
        const refused = storage.transactionSync(() => {
          const r = MachineTimeActor.admitJobs(access.context, now);
          // Its people hear why with the first run refused, if nothing told them yet.
          if (r !== null)
            MachineTimeActor.queueNotice(
              sql,
              MachineTimeOps.ratesOf(this.env.MACHINE_RATES),
              now,
              false,
              true,
            );
          return r;
        });
        if (refused !== null) throw refused;
        return json(UsageOps.ciAdmit(sql, { repoId: body.repoId }, now));
      }
      case "POST /usage/minutes/admit": {
        const { runnerId } = await readObject(request);
        if (!isStr(runnerId)) return contract("admit takes {runnerId}");
        const refused = storage.transactionSync(() =>
          MachineTimeActor.admit(access.context, runnerId, now),
        );
        if (refused !== null) throw refused;
        return noContent();
      }
      case "GET /usage/machines":
        if (!isService(access.opened)) TenantAuth.requireOwner(access, "read");
        return json(
          storage.transactionSync(() => {
            lapsed();
            const answer: MachineTime.Now = {
              ...MachineTimeOps.state(sql, rates(), now),
              refused: MachineTimeActor.refusedNow(access.context, now),
            };
            return answer;
          }),
        );
      case "GET /usage/machines/most":
        TenantAuth.requireOwner(access, "read");
        return json(
          storage.transactionSync(() => {
            lapsed();
            return MachineTimeOps.most(sql, rates(), now);
          }),
        );
      case "GET /usage/machines/workflow": {
        TenantAuth.requireOwner(access, "read");
        const url = new URL(request.url);
        const repoId = Number(url.searchParams.get("repoId"));
        const path = url.searchParams.get("path");
        if (!isId(repoId) || path === null || path === "")
          return contract("a workflow's use takes ?repoId=&path=");
        return json(MachineTimeOps.workflow(sql, repoId, path, now));
      }
      case "PUT /usage/machines":
      case "PUT /usage/machines/own": {
        const whose = key === "PUT /usage/machines" ? "site" : "own";
        if (whose === "own") TenantAuth.requireOwnerInPerson(access);
        const body = machineLimitOf(await readObject(request));
        return json(
          storage.transactionSync(() => {
            const told = MachineTimeOps.setLimit(sql, whose, body, now);
            // Those it may let go on hear it now.
            MachineTimeActor.queueLifted(access.context, now);
            lapsed();
            // Set at or below what's used, or near it, its people hear so now, whether or not a machine
            // runs. Raised clear of it, what they were told of the old one is settled.
            MachineTimeActor.queueNotice(sql, rates(), now, told);
            return whose === "site"
              ? MachineTimeOps.state(sql, rates(), now)
              : MachineTimeOps.most(sql, rates(), now);
          }),
        );
      }
      case "POST /usage/ci/charge": {
        const body = ciChargeOf(await readObject(request));
        // The 80% and 100% notices are recorded once a period (ci_notices); one crossed is queued
        // in the same transaction for auth, which tells the payer's people (usage-actor.ts).
        storage.transactionSync(() => {
          const { fresh, notice } = UsageOps.ciCharge(sql, body, now);
          if (fresh && body.machine !== undefined) {
            MachineTimeOps.charge(sql, body.machine, rates(), now);
            AgentTimeOps.addMachine(sql, body.machine, now);
          }
          if (fresh && body.workflow !== undefined) {
            MachineTimeOps.chargeJob(sql, body.period, body.workflow, rates());
            MachineTimeActor.queueNotice(sql, rates(), now);
          }
          if (notice === null) return;
          const { limits, usage } = UsageOps.usage(sql, now);
          if (limits.unlimited) return;
          QueueSql.enqueue(
            sql,
            {
              type: "usage/notice",
              metric: "ci",
              period: notice.period,
              level: notice.level,
              used: Math.ceil(usage.ciSeconds / 60),
              included: Math.ceil(limits.ciSeconds / 60),
              plan: limits.label,
              at: now,
            },
            { priority: Queue.PRIORITY_BACKGROUND },
          );
        });
        return noContent();
      }
      case "POST /usage/engine": {
        const body = engineOf(await readObject(request));
        storage.transactionSync(() => UsageOps.recordEngine(sql, body, now));
        return noContent();
      }
      case "GET /usage":
        if (!isService(access.opened)) TenantAuth.requireOwner(access, "read");
        return json(UsageOps.usage(sql, now));
      case "GET /usage/deletion": {
        TenantAuth.requireOwner(access, "read");
        // As its own list counts them, and not the plan's count of what it's stored.
        const counts = DirectorySql.selectRepoCounts(
          sql,
          access.context.entity.tenantId,
        );
        const facts: Usage.DeletionFacts = {
          repositories: counts.total,
          notPublic: counts.total - counts.public,
          ...ListingSql.deletionCounts(sql),
        };
        return json(facts);
      }
      default:
        return notFound();
    }
  }
}

// Rows read and written per invocation, on a counting serve (lib/row-meter.ts).
meterRows(TenantDomain);

export { MIGRATIONS, TenantDomain };
