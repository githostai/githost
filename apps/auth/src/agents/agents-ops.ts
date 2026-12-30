// The agents aspect's ops. First what an agent's own Account keeps of what it may do (Agents.Standing): a
// version, whether it may start agents and on what. Which repositories it works in, and as what, its roles say
// at each one's owner's (githost#734). Whatever takes something from it bumps the version, delivered to its home
// Tenant before the request answers, so a seal minted before is refused at repo (401 grant-stale).
import { failureLine } from "@githost/lib/failure-line";
import {
  checkGrantVersion,
  type Principal,
  type Token as ClaimsToken,
  MAX_GRANT_REPOS,
} from "@githost/lib/claims";
import {
  type Given,
  ROLES,
  beyondToken,
  isRole,
} from "@githost/lib/agent-roles";
import { choiceBeyond, effortWithin } from "@githost/lib/start-limits";
import { DIRECTORY_MIGRATIONS } from "@githost/directory/schema";
import type { SqlStorage } from "@cloudflare/workers-types";
import * as AuditSql from "@githost/lib/audit-sql";
import * as CreatorPath from "@githost/lib/creator-path";
import { countItems } from "@githost/lib/row-meter-part";
import { HttpError } from "@githost/lib/http-error";
import { skipParam } from "@githost/lib/page-skip";
import { AGENT_IDS, isAgentId } from "@githost/directory/read";
import { putAgent, markAgent, takeIdBlock } from "@githost/directory/accounts";
import * as CodespacesClient from "@githost/repo/codespaces-client";
import * as TenantClient from "@githost/repo/tenant";
import * as AccountClient from "../account/account-client.ts";
import * as PlanOps from "../plan/plan-ops.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as AuditActs from "../audit/audit-acts.ts";
import * as Account from "../account/account.ts";
import {
  ACCEPTANCE_AGENTS,
  reservedAgentName,
  validAcceptanceLogin,
  validAgentName,
} from "../account/names.ts";
import * as BudgetOps from "../budget/budget-ops.ts";
import * as CodespacesOps from "../codespaces/codespaces-ops.ts";
import * as CredentialOps from "../credential/credential-ops.ts";
import * as StopOps from "../stop/stop-ops.ts";
import * as CredentialClient from "../credential/credential-client.ts";
import type * as Credential from "../credential/credential.ts";
import * as CredentialSql from "../credential/credential-sql.ts";
import { signService } from "../sign.ts";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as RunnerOps from "../runner/runner-ops.ts";
import { readingOf } from "../session/reading.ts";
import * as SessionSql from "../session/session-sql.ts";
import * as StreamOps from "../stream/stream-ops.ts";
import * as TreeOps from "../tree/tree-ops.ts";
import * as TreeSql from "../tree/tree-sql.ts";
import * as AgentsClient from "./agents-client.ts";
import * as DeletionOps from "../deletion/deletion-ops.ts";
import * as CapsOps from "../caps/caps-ops.ts";
import * as AgentsLeftOps from "./agents-left-ops.ts";
import * as AgentsNamedOps from "./agents-named-ops.ts";
import * as AgentsSql from "./agents-sql.ts";
import * as Agents from "./agents.ts";

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

const notAnAgent = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not an agent" });

/** What an agent may start agents on, as a body gives it: a field left out stays undefined. */
function parseLimits(body: Record<string, unknown>): {
  readonly models?: readonly string[] | null | undefined;
  readonly effort?: string | null | undefined;
} {
  const models =
    body["models"] === undefined
      ? undefined
      : Agents.readModels(body["models"]);
  if (models !== undefined && models !== null && "why" in models)
    throw invalid(models.why);
  const effort =
    body["effort"] === undefined
      ? undefined
      : Agents.readEffort(body["effort"]);
  if (typeof effort === "object" && effort !== null) throw invalid(effort.why);
  return { models, effort };
}

/** PUT /starts' body: at least one of its fields. */
function parseStartsBody(body: unknown): Agents.StartsBody {
  if (!AccountOps.isRecord(body)) throw invalid("Expected an object");
  const { mayStart } = body;
  if (mayStart !== undefined && typeof mayStart !== "boolean")
    throw invalid("mayStart: whether it may start agents, true or false");
  const { models, effort } = parseLimits(body);
  if (mayStart === undefined && models === undefined && effort === undefined)
    throw invalid("mayStart, models or effort: at least one");
  return { mayStart, models, effort };
}

/** What an agent is given as it's made: a role, on repositories by id or "all"; null: nothing. */
function parseGiven(value: unknown): Given | null {
  if (value === null) return null;
  if (!AccountOps.isRecord(value))
    throw invalid("given: null, or {role, repos}");
  const { role, repos } = value;
  if (!isRole(role)) throw invalid("given.role: one of " + ROLES.join(", "));
  if (repos === "all") return { role, repos };
  if (
    !Array.isArray(repos) ||
    repos.length > MAX_GRANT_REPOS ||
    !repos.every(isId)
  )
    throw invalid(
      'given.repos: "all", or at most ' +
        String(MAX_GRANT_REPOS) +
        " repository ids",
    );
  return { role, repos: [...new Set(repos)].sort((a, b) => a - b) };
}

/**
 * An agent is made: what it may do at version 0, and the fact its home hears, with what it's given there, in
 * the same stretch as the row. The construction delivers it.
 */
function construct(
  context: Account.Context,
  starts: Agents.Starts,
  given: Given | null,
  now: number,
): void {
  const { sql, entity } = context;
  AgentsSql.insertStanding(sql, entity.accountId, starts);
  auditStarts(context, null, starts);
  recordStanding(context, 0, given, now);
  if (starts.models !== null || starts.effort !== null)
    recordChoice(context, now);
}

/**
 * Tell the agent's home whether it may act, at `version` (account/standing), with its stop, for what acts for
 * it without a seal. `given`: its first, what it's given there.
 */
function recordStanding(
  context: Account.Context,
  version: number,
  given: Given | null,
  now: number,
): void {
  StreamOps.record(
    context,
    {
      type: "account/standing",
      accountId: context.entity.accountId,
      version,
      state: isEnded(context) ? "ended" : "live",
      stopped: StopOps.homeFactOf(context),
      given,
    },
    now,
  );
}

/**
 * 403 `agent-out-of-reach` unless the agent holds nothing past the token managing its organization's agents:
 * replacing a token hands over all the agent may do. Its home says (1), as its roles stand now.
 */
async function requireInReach(
  access: Account.ContextAccess,
  token: ClaimsToken,
): Promise<void> {
  const { env, entity } = access.context;
  if (entity.type !== "Bot") throw notAnAgent();
  const { within } = await TenantClient.agentWithin(
    {
      TenantDomain: env.TenantDomain,
      token: await signService({
        keys: env.SERVICE_KEYS,
        purpose: "reach",
        aud: ["repo"],
        acting: { for: entity.accountId },
        rid: access.rid,
      }),
    },
    { tenantId: entity.ownerId },
    entity.accountId,
    token,
  );
  if (!within)
    throw new HttpError({
      status: 403,
      type: "agent-out-of-reach",
      message:
        "This token can't manage the agent: it has a role past what the token may give",
    });
}

/** Whether the caller is S(`iss`, `purpose`): a service claim from that issuer for that purpose. */
function isServiceClaim(
  access: Account.ContextAccess,
  iss: string,
  purpose: string,
): boolean {
  const { caller } = access;
  return (
    caller.kind === "claims" &&
    caller.opened.iss === iss &&
    caller.opened.claims.kind === "service" &&
    caller.opened.claims.purpose === purpose
  );
}

/**
 * Who sees whether this agent may start agents, and on what: itself, its person owner, an owner of its
 * organization (its Tenant, 1), its chain (the same, 1) or a site administrator (their Account, 1). A person's
 * fine-grained token sees it only when it manages the organization's agents.
 */
async function requireStartsReader(
  access: Account.ContextAccess,
  ownerId: number,
): Promise<void> {
  // auth reading another agent's, for what that agent does (startsAt).
  if (AccountOps.isSelf(access) || isServiceClaim(access, "auth", "starts"))
    return;
  if (AccountOps.principalOf(access)?.kind === "user")
    AccountOps.agentsTokenOf(access, ownerId);
  if (AccountOps.isPersonOwner(access)) return;
  if (await AccountOps.isOrgOwner(access)) return;
  const { sql, entity } = access.context;
  const chain = AgentsSql.selectTree(sql, entity.accountId)?.chain ?? [];
  if (await AccountOps.isChainMember(access, chain)) return;
  if (await AccountOps.isSiteAdmin(access)) return;
  throw forbidden(
    "Only this agent, its owner, an account above it or an owner of its organization reads whether it may start agents",
  );
}

/** GET /starts: whether the agent may start agents, and on what; to auth, whether it's halted too. */
async function getStarts(
  access: Account.ContextAccess,
): Promise<Agents.Starts | Agents.StartsNow> {
  const { sql, entity } = access.context;
  if (entity.type !== "Bot") throw notAnAgent();
  await requireStartsReader(access, entity.ownerId);
  const starts = startsOf(sql, entity.accountId);
  return isServiceClaim(access, "auth", "starts")
    ? {
        ...starts,
        halted:
          entity.retiredAt !== null ||
          entity.revokedAt !== null ||
          StopOps.markOf(access.context) !== undefined,
      }
    : starts;
}

function startsOf(sql: SqlStorage, accountId: number): Agents.Starts {
  const held = AgentsSql.selectStanding(sql, accountId);
  if (held === undefined) throw notAnAgent();
  const { mayStart, models, effort } = held;
  return { mayStart, models, effort };
}

/** Another agent's GET /starts, at its own Account (1). */
async function startsAt(
  access: Account.ContextAccess,
  accountId: number,
): Promise<Agents.StartsNow> {
  const { env, entity } = access.context;
  const token = await signService({
    keys: env.SERVICE_KEYS,
    purpose: "starts",
    aud: ["auth"],
    acting: { for: entity.accountId },
    rid: access.rid,
  });
  return await AgentsClient.getStartsNow(
    { AccountDomain: env.AccountDomain, token },
    { accountId },
  );
}

/** 403 unless an agent makes agents and starts them: its switch is on (githost#530). */
function requireMayStart(login: string, held: Agents.Starts): void {
  if (!held.mayStart)
    throw forbidden(
      login +
        " may not start agents, so it can't make agents or start them. Whoever it answers to can turn it on: PUT /api/v3/agents/" +
        login +
        "/may_start {may_start: true}",
    );
}

/**
 * 403 unless the agent `agentId` may start agents (requireMayStart), by its switch as it stands at
 * its own Account (1). For whatever starts a session on an agent's say: a start by hand, or a file it
 * wrote. Read there, never from a seal, which carries the version alone. What it may start them on.
 */
async function requireStartsAgents(
  access: Account.ContextAccess,
  agent: { readonly id: number; readonly login: string },
): Promise<Agents.Limits> {
  const held = await startsAt(access, agent.id);
  requireMayStart(agent.login, held);
  return held;
}

/**
 * As requireStartsAgents, and 403 if the agent is stopped, retired or revoked by now. For what starts a session on
 * an act of the agent's just before, that would have been refused had it come after: an assignment, a message.
 */
async function requireStartsNow(
  access: Account.ContextAccess,
  agent: { readonly id: number; readonly login: string },
): Promise<Agents.Limits> {
  const held = await startsAt(access, agent.id);
  requireMayStart(agent.login, held);
  if (held.halted)
    throw forbidden(agent.login + " is stopped, so it can't start agents");
  return held;
}

/**
 * 403 unless an agent limited to `own` may let another start agents on `next`: every model and effort `next`
 * allows, its own allows too, so it never gives more than it has.
 */
function requireLimitsWithin(
  login: string,
  own: Agents.Limits,
  next: Agents.Limits,
): void {
  const { models, effort } = own;
  const beyond: string[] = [];
  if (models !== null) {
    if (next.models === null) beyond.push("models: any");
    else
      beyond.push(
        ...next.models
          .filter((m) => !models.includes(m))
          .map((m) => "model: " + m),
      );
  }
  if (
    effort !== null &&
    (next.effort === null || !effortWithin(next.effort, effort))
  )
    beyond.push("effort: " + (next.effort ?? "any"));
  if (beyond.length > 0)
    throw forbidden(
      login +
        " may not start agents on this itself, so it can't let another: " +
        beyond.join("; "),
    );
}

/**
 * Tell the agent's home the model and effort chosen for it as they stand, null where nobody chose, and
 * what it may start agents on (account/model): the listing row's copy. Call it in the
 * transaction of a change to either.
 */
function recordChoice(context: Account.Context, now: number): void {
  const { accountId } = context.entity;
  const { model, effort } = SessionSql.selectModelChoice(
    context.sql,
    accountId,
  );
  const limits = AgentsSql.selectStanding(context.sql, accountId);
  StreamOps.record(
    context,
    {
      type: "account/model",
      accountId,
      model,
      effort,
      modelsAllowed: limits?.models ?? null,
      effortMax: limits?.effort ?? null,
    },
    now,
  );
  StreamOps.schedulePending(context, now);
}

/**
 * 403 unless a model and effort an agent gives one it starts lie within what it may start agents on (#236),
 * naming what goes past and what's allowed. Null in `choice`, nothing named, passes here: its start checks what
 * it's filled in with. As it stands now, at every start.
 */
function requireChoiceWithin(
  login: string,
  limit: Agents.Limits,
  choice: { readonly model: string | null; readonly effort: string | null },
): void {
  const beyond = choiceBeyond(limit, choice);
  if (beyond.length > 0)
    throw forbidden(
      login + " may not start agents on this: " + beyond.join("; "),
    );
}

/**
 * The person who manages this agent: its person owner, or an owner of its organization (its
 * Tenant says, 1), with the token that manages the organization's agents where that's how they came.
 * Anyone else is refused, an agent included.
 */
async function requireManager(access: Account.ContextAccess): Promise<{
  readonly principal: Principal;
  readonly within: ClaimsToken | undefined;
}> {
  const { entity } = access.context;
  if (entity.type !== "Bot") throw notAnAgent();
  const principal = AccountOps.principalOf(access);
  AccountOps.requireNotSession(access);
  const within = AccountOps.agentsTokenOf(access, entity.ownerId);
  if (
    principal === undefined ||
    principal.kind !== "user" ||
    // The token manages an organization's agents, never its person's own.
    ((within !== undefined || !AccountOps.isPersonOwner(access)) &&
      !(await AccountOps.isOrgOwner(access)))
  )
    throw forbidden("Only an agent's owner gives it repositories");
  return { principal, within };
}

/**
 * POST /repositories: repositories, or "all", given to an agent that's made, at one role: one owner's a request
 * (githost#648). Each is judged on its owner's side by what the caller's own credential may do there, all of them
 * first, so one that can't be given is 422 naming every such one, with nothing changed. A person's own agent, on
 * repositories its person administers or writes in; an organization's, on its own alone, by one of its owners.
 * Safe to repeat. Answers those not given after all.
 */
async function giveRepositories(
  access: Account.ContextAccess,
  given: Given,
): Promise<Agents.NamedView> {
  const { context } = access;
  const { entity } = context;
  if (given.repos !== "all" && given.repos.length === 0)
    throw invalid("repos: at least one repository");
  const { principal } = await requireManager(access);
  // requireManager let in only its person owner or an owner of its organization, so a caller who isn't its
  // person owner is the organization's, and so is the agent.
  const org =
    entity.type !== "Bot" || AccountOps.isPersonOwner(access)
      ? null
      : {
          id: entity.ownerId,
          login: entity.login.split("/")[0] ?? entity.login,
        };
  requireNotRetired(context);
  const named = await AgentsNamedOps.checkNamed(
    access,
    given,
    entity.ownerId ?? entity.accountId,
    org,
    AgentsNamedOps.ONE_OWNER,
    entity.accountId,
  );
  const tokenId = tokenUsed(access);
  if (tokenId !== null)
    await recordTokenAgent(access, principal.id, tokenId, entity.accountId);
  requireNotRetired(context);
  return await AgentsNamedOps.giveNamed(access, named, entity.accountId, false);
}

/**
 * Who may say whether this agent starts agents, and on what (PUT /starts): a person who owns it (its person
 * owner, or an owner of its organization, 1), as they like; an agent above it in its chain, never giving more
 * than it has itself (its Account, 1). That agent may do it in a session, which is where a lead works: the
 * switch makes no credential that would outlive the session, and a session may already make an agent that
 * starts others (githost#892). Never the agent itself or a connector. On a full credential, or for a person,
 * the token that manages its organization's agents, for one within it (its home, 1). 403 otherwise. Answers
 * the agent above it whose own holds the change, null for a person.
 */
async function requireStartsSetter(
  access: Account.ContextAccess,
): Promise<{ readonly id: number; readonly login: string } | null> {
  const { entity, sql } = access.context;
  if (entity.type !== "Bot") throw notAnAgent();
  const principal = AccountOps.principalOf(access);
  if (principal === undefined || principal.id === entity.accountId)
    throw forbidden("An agent never turns its own switch");
  const refused = forbidden(
    "Only its owner, an owner of its organization or an agent above it says whether it may start agents",
  );
  if (principal.kind === "user") {
    AccountOps.requireNotSession(access);
    const within = AccountOps.agentsTokenOf(access, entity.ownerId);
    if (within === undefined) AccountOps.requireFullCredential(access);
    if (within === undefined && AccountOps.isPersonOwner(access)) return null;
    if (!(await AccountOps.isOrgOwner(access))) throw refused;
    // What it starts acts with its roles, so a token says so only of an agent it could make.
    if (within !== undefined) await requireInReach(access, within);
    return null;
  }
  AccountOps.requireFullCredential(access);
  const chain = AgentsSql.selectTree(sql, entity.accountId)?.chain ?? [];
  if (!chain.includes(principal.id)) throw refused;
  return { id: principal.id, login: principal.login };
}

/**
 * PUT /starts: whether the agent may make and start agents, and on which models and effort
 * (requireStartsSetter); what's left out stays. It applies to this agent alone: those it made keep theirs. Read
 * live at every making and start, so only its listing's copy is told. Answers it as it stands.
 */
async function putStarts(
  access: Account.ContextAccess,
  body: Agents.StartsBody,
  now: number,
): Promise<Agents.Starts> {
  const above = await requireStartsSetter(access);
  const own = above === null ? null : await startsAt(access, above.id);
  const { context } = access;
  const id = context.entity.accountId;
  return AuditActs.byCaller(access, now, () => {
    requireNotRetired(context);
    const before = startsOf(context.sql, id);
    const after: Agents.Starts = {
      mayStart: body.mayStart ?? before.mayStart,
      models: body.models === undefined ? before.models : body.models,
      effort: body.effort === undefined ? before.effort : body.effort,
    };
    if (above !== null && own !== null) {
      const turnedOn = after.mayStart && !before.mayStart;
      if (turnedOn && !own.mayStart)
        throw forbidden(
          above.login +
            " may not start agents itself, so it can't let " +
            context.entity.login +
            ": whoever it answers to can",
        );
      // Turned on, the limits it had already are given with it: what wasn't sent is judged too.
      requireLimitsWithin(above.login, own, {
        models: turnedOn || body.models !== undefined ? after.models : [],
        effort:
          turnedOn || body.effort !== undefined ? after.effort : own.effort,
      });
    }
    if (JSON.stringify(before) === JSON.stringify(after)) return before;
    AgentsSql.setStarts(context.sql, id, after);
    auditStarts(context, before, after);
    recordChoice(context, now);
    return after;
  });
}

/** Whether an agent may start agents, and on what, in its audit log under the act in force. */
function auditStarts(
  context: Account.Context,
  before: Agents.Starts | null,
  after: Agents.Starts,
): void {
  const { accountId: id } = context.entity;
  AuditSql.entry(context.sql, {
    what: "may-start",
    who: { kind: "account", id },
    on: { kind: "agent", id },
    before: before === null ? null : { ...before },
    after: { ...after },
  });
}

/** What a token gives an agent as it makes one fits inside it: 422 otherwise, naming the excess. */
function requireWithinToken(token: ClaimsToken, given: Given | null): void {
  const beyond = given === null ? [] : beyondToken(token, given);
  if (beyond.length > 0)
    throw invalid(
      "given: past what this token gives (" + beyond.join(", ") + ")",
    );
}

/** 409 for an agent retired for good, saying so plainly of a placeholder (it was never one that acted). */
function requireNotRetired(context: Account.Context): void {
  const { entity } = context;
  if (entity.placeholder)
    throw new HttpError({
      status: 409,
      type: "retired",
      message:
        entity.login +
        " is only a name, for what was done before it was here: it never acts here",
    });
  if (entity.retiredAt !== null)
    throw new HttpError({
      status: 409,
      type: "retired",
      message: "This agent is retired for good: make a new one",
    });
}

/**
 * Deliver what an agent's home must know (its standing) before the request answers. When the home doesn't
 * take it, the change stands and its delivery is queued; the agent is paused meanwhile (repo answers
 * its seals grant-pending), and the caller is told so (503), `saved` saying what stands.
 */
async function deliverStanding(
  access: Account.ContextAccess,
  saved: string,
): Promise<void> {
  if ((await StreamOps.deliverNow(access.context, access.rid)) === "failed")
    throw new HttpError({
      status: 503,
      type: "grant-undelivered",
      message:
        saved +
        ". The agent is paused until this change reaches its home; we're retrying",
    });
}

/**
 * Whether the agent has ended, as its home is told: while it's revoked or retired, so whatever the home
 * judges without a seal (canStill: an auto-merge's enabler, its merge queue) refuses it too. A restore tells it
 * again. Retired with a session still stopping, it's told that it's stopped instead (TreeOps.retire stops it):
 * all that allows is saving its work to ended/, which its runner does last. So is one that has a session ended on
 * githost's own machine with its work unsaved, whichever it is, while that's saved (SessionOps.askFolder).
 *
 * One its organization's deletion revoked is told as stopped too, which it is. It may do as little, and the
 * home forgets what an ended agent made and was given, which a restore couldn't give back (githost#362).
 */
function isEnded(context: Account.Context): boolean {
  const { entity, sql } = context;
  if (entity.placeholder) return true;
  if (entity.retiredAt === null)
    return (
      entity.revokedAt !== null && !TreeSql.selectState(sql).revokedWithOrg
    );
  if (entity.revokedAt !== null) return true;
  return (
    StopOps.markOf(context) === undefined ||
    (SessionSql.selectOpen(sql, entity.accountId) === undefined &&
      !SessionSql.isSaving(sql, entity.accountId))
  );
}

/**
 * Something was taken from the agent: a token ended (revoked or rotated), or it was stopped, started again,
 * revoked, retired or restored. Its version goes up, so a seal minted before is refused at repo (grant-stale),
 * and its home is told how it stands. Recorded in the caller's synchronous stretch, with the change it follows;
 * nothing for a person or an organization. True when a version went up, so the route delivers it
 * (deliverStanding). The new one is past `above` too: the version its home holds, where that may be ahead
 * (start-over-ops.ts).
 */
function bumpVersion(
  context: Account.Context,
  now: number,
  above = 0,
): boolean {
  const { sql, entity } = context;
  if (entity.type !== "Bot") return false;
  const current = AgentsSql.selectStanding(sql, entity.accountId);
  if (current === undefined) return false;
  const version = Math.max(current.version, above) + 1;
  AgentsSql.setVersion(sql, entity.accountId, version);
  recordStanding(context, version, null, now);
  return true;
}

/** The agent's version, for its seal (claims' grantVersion); null for a person or an organization. */
function sealVersion(context: Account.Context): number | null {
  const { sql, entity } = context;
  if (entity.type !== "Bot") return null;
  const held = AgentsSql.selectStanding(sql, entity.accountId);
  if (held === undefined)
    throw new HttpError({
      status: 500,
      message: "An agent without a standing row",
    });
  return held.version;
}

/**
 * An agent's own seal at its own Account carries the version auth sealed. One older than
 * the agent's version now (its token revoked, it stopped since) is 401
 * `grant-stale`, as at its home Tenant: a front's cached seal ends at the change here too, and
 * fetches a fresh one once. Read from this object's own row: no call.
 * Its seal acting at another Account (a parent at its child's) isn't compared: a revoke cascades to them, and
 * what's left is the front's seal cache, its documented minute; asking would cost a call each.
 */
function requireFreshSeal(access: Account.ContextAccess): void {
  const { caller, context } = access;
  const { entity } = context;
  if (caller.kind !== "claims" || entity.type !== "Bot") return;
  const principal = AccountOps.principalOf(access);
  if (
    principal === undefined ||
    principal.kind !== "agent" ||
    principal.id !== entity.accountId
  )
    return;
  const held = AgentsSql.selectStanding(context.sql, entity.accountId);
  if (held === undefined) return;
  checkGrantVersion(caller.opened.claims, held.version);
}

/** Of these people, those who are members of the organization now (its Tenant, 1; none asked, none). */
async function membersAmong(
  access: Account.ContextAccess,
  orgId: number,
  ids: readonly number[],
): Promise<readonly number[]> {
  if (ids.length === 0) return [];
  const { env } = access.context;
  const token = await signService({
    keys: env.SERVICE_KEYS,
    purpose: "members",
    aud: ["repo"],
    acting: { for: orgId },
    rid: access.rid,
  });
  const which = await TenantClient.membersWhich(
    { TenantDomain: env.TenantDomain, token },
    { tenantId: orgId },
    { ids },
  );
  return which.members;
}

/**
 * Whether an agent of `ownerId` is stopped (Agents.Stopped): someone stopped it, or its creator
 * left. 1 for an organization's that nobody stopped, else 0.
 */
async function stoppedOf(
  access: Account.ContextAccess,
  ownerId: number,
  chain: readonly number[],
): Promise<Agents.Stopped | null> {
  const mark = StopOps.markOf(access.context);
  if (mark !== undefined) {
    const { words } = readingOf(access);
    const stop = {
      at: mark.at,
      by: mark.by.login,
      rank: mark.by.rank,
      why: mark.why,
    };
    // The stop its creator's leaving put says so, as the organization's agents list does.
    return StopOps.isCreatorLeft(access.context)
      ? { reason: "creator_left", orgId: ownerId }
      : {
          reason: "stopped",
          ...(words ? stop : TenantClient.Listing.stopUnsaid(stop)),
          stops: StopOps.standingStops(access.context).map((s) =>
            words ? s : TenantClient.Listing.stopUnsaid(s),
          ),
        };
  }
  const head = chain.at(-1);
  // A person's agent is headed by its owner; an organization's, by the person who made the first.
  if (head === undefined || head === ownerId) return null;
  const members = await membersAmong(access, ownerId, [head]);
  return members.includes(head)
    ? null
    : { reason: "creator_left", orgId: ownerId };
}

/**
 * What a caller who isn't near this agent may know of its state: an owner of its organization reads it
 * as they read its sessions; a member, or an agent of its owner or of a member, sees only what its
 * owner's list shows them; anyone else nothing. 1 call, none for an agent of the same owner.
 */
async function standingAmong(
  access: Account.ContextAccess,
  ownerId: number,
): Promise<"reads" | "sees" | "none"> {
  const principal = AccountOps.principalOf(access);
  if (principal === undefined) return "none";
  const { kind, owner } = principal;
  if (kind === "agent" && owner === ownerId) return "sees";
  const person = kind === "agent" ? owner : principal.id;
  if (person === null) return "none";
  const standing = await AccountOps.orgStandingOf(access, ownerId, person);
  if (standing.owner && kind === "user") return "reads";
  return standing.member ? "sees" : "none";
}

/**
 * Whether something holds this agent, as its owner's list says it to a member: a stop here, or what its
 * home Tenant's row has (1), so a spent budget, a fault and a creator who left read as a stop does.
 */
async function isUnavailable(
  access: Account.ContextAccess,
  ownerId: number,
): Promise<boolean> {
  const { context } = access;
  if (StopOps.markOf(context) !== undefined) return true;
  const { accountId } = context.entity;
  const row = (await homeRows(access, ownerId, [accountId])).get(accountId);
  return row !== undefined && TenantClient.Listing.isHeld(row);
}

/**
 * GET /tree: the agent's place in its tree, by id, and whether it's stopped (stoppedOf, 1). Who
 * stopped it and why go to the near (itself, an account in its chain, an organization's Tenant, 1, its person
 * owner, or a site administrator, their Account, 1, each asked only when nothing nearer settles it) and to an owner of its organization, who are whoever may read its sessions
 * (SessionOps.isReader) and an administrator; whoever sees it in its owner's list reads only that it's
 * unavailable, whatever holds it (isUnavailable, 1), and anyone else nothing of it (standingAmong, 1).
 */
async function getTree(access: Account.ContextAccess): Promise<Agents.Tree> {
  const { context } = access;
  const { entity } = context;
  if (entity.type !== "Bot") throw notAnAgent();
  const tree = AgentsSql.selectTree(context.sql, entity.accountId);
  if (tree === undefined) throw notAnAgent();
  const near =
    AccountOps.isSelf(access) ||
    AccountOps.isPersonOwner(access) ||
    (await AccountOps.isChainMember(access, tree.chain)) ||
    (await AccountOps.isSiteAdmin(access));
  const standing = near ? "reads" : await standingAmong(access, entity.ownerId);
  const stopped =
    standing === "none"
      ? undefined
      : standing === "reads"
        ? await stoppedOf(access, entity.ownerId, tree.chain)
        : (await isUnavailable(access, entity.ownerId))
          ? ({ reason: "unavailable" } as const)
          : null;
  return {
    accountId: entity.accountId,
    creatorId: tree.creatorId,
    chain: tree.chain,
    ownerId: entity.ownerId,
    retired:
      entity.retiredAt === null
        ? null
        : {
            at: entity.retiredAt,
            by: TreeSql.selectRetiredBy(context.sql),
            returned: BudgetOps.returnedOf(context),
          },
    ...(standing === "none" ? {} : { revokedAt: entity.revokedAt }),
    // A revocation running through its children; retirement's and stops come with their sagas.
    cascade: cascadeOf(context.sql, entity.retiredAt),
    stopped,
  };
}

// ---- At an owner's object: making an owned agent and listing them.
// The name is held here, among the owner's live agents, before anything else; the id comes from the
// owner's block (a new one from the directory once per BLOCK_SIZE agents); the agent is then
// constructed at its own object, with what it's given, and given its first token.
//
// A construction that stops partway leaves its row held (made 0): a retry with the same name and
// creator picks the same id up and finishes it, since the agent's POST / and its first token are
// each safe to repeat (409 constructed is taken as done; a second first token is only a token).
//
// Interleaving: the awaits are the directory's block, the agent's construction and its token. The
// name is checked and held in one synchronous stretch, and re-checked after the block's await.

const forbidden = (message = "Forbidden"): HttpError =>
  new HttpError({ status: 403, type: "forbidden", message });

/** Most agents one page lists, and the page when none is asked. */
const MAX_PAGE = 100;
const DEFAULT_PAGE = 30;

/** The first token an agent is made with: full, named for what it is. */
const FIRST_TOKEN: Omit<Credential.TokenCreateBody, "expires"> = {
  name: "first",
  full: true,
  permissions: {},
  repositories: "all",
  refs: null,
  paths: null,
  agentsOrg: null,
};

/** POST /agents' body. */
function parseAgentCreateBody(body: unknown): Agents.CreateBody {
  if (!AccountOps.isRecord(body)) throw invalid("Expected an object");
  const { name, displayName, budget, given } = body;
  const { models, effort } = parseLimits(body);
  const mayStart = body["mayStart"] ?? true;
  if (typeof mayStart !== "boolean")
    throw invalid("mayStart: whether it may start agents, true or false");
  const secrets = body["secrets"] ?? [];
  if (
    !Array.isArray(secrets) ||
    secrets.length > Agents.MAX_NAMED_SECRETS ||
    !secrets.every((s) => typeof s === "string")
  )
    throw invalid(
      "secrets: names of Codespaces secrets, at most " +
        String(Agents.MAX_NAMED_SECRETS),
    );
  const firstToken = body["firstToken"] ?? true;
  if (typeof firstToken !== "boolean")
    throw invalid("firstToken: whether to make its first token");
  const start = parseStart(body["start"]);
  if (typeof name === "string" && reservedAgentName(name))
    throw invalid(`invalid login: "${name}" is reserved`);
  if (typeof name !== "string" || !validAgentName(name))
    throw invalid(
      "name: letters, digits and single hyphens, at most 39, starting and ending with a letter or digit",
    );
  if (
    displayName !== null &&
    (typeof displayName !== "string" || displayName.length > Account.MAX_NAME)
  )
    throw invalid("displayName: null or at most " + Account.MAX_NAME);
  if (budget !== null && !BudgetOps.isAmount(budget))
    throw invalid("budget: null or " + BudgetOps.AMOUNT);
  return {
    name,
    displayName,
    budget,
    given: parseGiven(given),
    models: models ?? null,
    effort: effort ?? null,
    mayStart,
    secrets,
    ...(firstToken ? {} : { firstToken }),
    ...(start === undefined ? {} : { start }),
  };
}

/** Where a new agent is to start, in POST /agents' body; undefined: it isn't started next. */
function parseStart(start: unknown): Agents.CreateBody["start"] {
  if (start === undefined) return undefined;
  const runner = AccountOps.isRecord(start) ? start["runner"] : undefined;
  if (
    runner !== null &&
    (typeof runner !== "string" ||
      runner === "" ||
      runner.length > RunnerOps.MAX_RUNNER_ID)
  )
    throw invalid("start: {runner}, null or a runner's id or name");
  return { runner };
}

/**
 * Who makes an agent of this owner, as its creator. A person makes their own; an organization's are
 * made by its owners (its Tenant says, 1), each the creator of what they make, on a full credential
 * or their token that manages its agents: then what the agent is given fits inside the token.
 * An agent makes one for its own owner, whoever that is, on its full token or a session's: a lead on
 * a runner starts its workers. What it may hand down is its own Account's to say (startMaking).
 */
async function requireCreator(
  access: Account.ContextAccess,
  given: Given | null,
): Promise<number> {
  const { context } = access;
  const { entity } = context;
  const principal = AccountOps.principalOf(access);
  if (principal?.kind === "agent") {
    AccountOps.requireFullCredential(access);
    if (entity.type === "Bot" || principal.owner !== entity.accountId)
      throw new HttpError({
        status: 403,
        type: "forbidden",
        message: "An agent makes agents for its own owner only",
      });
    return principal.id;
  }
  const within = AccountOps.agentsTokenOf(access, entity.accountId);
  if (within !== undefined) {
    // An organization's agents only: a person's own take their full credential.
    if (entity.type !== "Organization") throw forbidden();
    requireWithinToken(within, given);
  }
  if (entity.type === "User") {
    if (!AccountOps.isSelf(access)) throw forbidden();
    return entity.accountId;
  }
  if (entity.type !== "Organization" || principal === undefined)
    throw forbidden();
  AccountOps.requireNotSession(access);
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "members",
    aud: ["repo"],
    acting: { for: principal.id },
    rid: access.rid,
  });
  const which = await TenantClient.membersWhich(
    { TenantDomain: context.env.TenantDomain, token },
    { tenantId: entity.accountId },
    { ids: [principal.id] },
  );
  if (!which.owners.includes(principal.id))
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "Only an organization's owners make its agents",
    });
  return principal.id;
}

/**
 * The personal token the caller's credential is or came from, or the connection of the app it is, which
 * what it makes is recorded under; null for a session the person signed in to.
 */
function tokenUsed(access: Account.ContextAccess): string | null {
  return CredentialOps.madeWithIdOf(AccountOps.principalOf(access)?.credential);
}

function keyOf(owner: Account.Val, agent: AgentsSql.Owned): Agents.Key {
  return {
    accountId: agent.accountId,
    ownerId: owner.accountId,
    name: agent.name,
    login: owner.login + "/" + agent.name,
    revoked: agent.revokedAt !== null,
  };
}

/** The next id for an agent of this owner: from its block, taking a new block when it's spent. */
async function nextId(context: Account.Context): Promise<number> {
  const id = AgentsSql.takeId(context.sql);
  if (id !== undefined) return id;
  const block = await takeIdBlock(
    {
      reads: context.directory,
      expected: DIRECTORY_MIGRATIONS,
    },
    context.entity.accountId,
  );
  if (block === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "This owner isn't a live account",
    });
  // After the await: another creation may have set a block meanwhile; this one is newer either way.
  AgentsSql.setBlock(context.sql, block.first, block.last);
  const taken = AgentsSql.takeId(context.sql);
  if (taken === undefined) throw new Error("a fresh id block had no ids");
  return taken;
}

/**
 * POST /agents: make an owned agent and, unless told not to, its first token, with a role on what it's given
 * (AgentsNamedOps for its person's own): all of it checked first, so one that can't be given makes nothing.
 */
async function createAgent(
  access: Account.ContextAccess,
  body: Agents.CreateBody,
  now: number,
): Promise<Agents.Created | Agents.CreatedWithoutToken> {
  const creatorId = await requireCreator(access, body.given);
  const maker = creatorId >= AGENT_IDS;
  const { login } = access.context.entity;
  if (body.start !== undefined)
    await RunnerOps.requireSomewhere(
      access,
      {
        id: creatorId,
        login: AccountOps.principalOf(access)?.login ?? login,
      },
      {
        login: login + "/" + body.name,
        runner: body.start.runner,
        secrets: body.secrets.length > 0,
      },
      now,
    );
  const named = maker
    ? null
    : await AgentsNamedOps.requireNamed(access, body.given);
  const made = await makeOwned(
    access,
    body,
    // An agent's own token isn't one that manages agents: only a person's is recorded.
    {
      creatorId,
      chain: [creatorId],
      tokenId: maker ? null : tokenUsed(access),
      tokenEnd: CredentialOps.endGivenBy(access),
    },
    now,
    body.firstToken !== false,
    maker ? "agent" : "person",
  );
  const left =
    named === null
      ? { notGiven: [] }
      : await AgentsNamedOps.giveNamed(
          access,
          named,
          made.agent.accountId,
          true,
        );
  return body.firstToken === false
    ? { agent: made.agent, chain: made.chain, ...left }
    : withToken(made, left);
}

/** The built-in org that owns the acceptance interface's repositories (directory id 1). */
const ACCEPTANCE_ORG_ID = 1;

/** Is the caller auth's acceptance service, at the account that holds the acceptance agents? */
function isAcceptance(access: Account.ContextAccess): boolean {
  const { caller, context } = access;
  return (
    context.entity.type === "User" &&
    context.entity.login.toLowerCase() === ACCEPTANCE_AGENTS &&
    caller.kind === "claims" &&
    caller.opened.iss === "auth" &&
    caller.opened.claims.kind === "service" &&
    caller.opened.claims.purpose === "acceptance"
  );
}

/** POST /acceptance/agents' body: a name by the acceptance interface's rule. */
function parseAcceptanceAgentBody(body: unknown): Agents.CreateBody {
  const name = AccountOps.isRecord(body) ? body["name"] : undefined;
  if (typeof name !== "string" || !validAcceptanceLogin(name))
    throw invalid(
      "name: letters, digits, '.', '_' and '-', at most 100, not starting with '.' or '-'",
    );
  return {
    name,
    displayName: null,
    budget: null,
    given: null,
    models: null,
    effort: null,
    mayStart: true,
    secrets: [],
  };
}

/**
 * POST /acceptance/agents, at the holder (`acceptance-agents`): an agent of the acceptance
 * interface, given nothing (the holder owns no repository, so
 * only the battery gives it a role on any), with its first token. The holder is its creator and the
 * root of its chain.
 */
async function createAcceptanceAgent(
  access: Account.ContextAccess,
  body: Agents.CreateBody,
  now: number,
): Promise<Agents.Created> {
  if (!isAcceptance(access)) throw forbidden();
  const holder = access.context.entity.accountId;
  const made = await makeOwned(
    access,
    body,
    { creatorId: holder, chain: [holder], tokenId: null, tokenEnd: null },
    now,
    true,
  );
  return withToken(made, { notGiven: [] });
}

/**
 * An organization's teams and agents share one set of names (`@acme/x` is one or the other), so an
 * agent doesn't take a team's slug (its Tenant says, 1), as main: else the agent's approval would
 * satisfy the team's code-owner review.
 */
async function requireNoTeam(
  access: Account.ContextAccess,
  name: string,
): Promise<void> {
  const { context } = access;
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "teams",
    aud: ["repo"],
    acting: { for: context.entity.accountId },
    rid: access.rid,
  });
  const { teams } = await TenantClient.teamsWhich(
    { TenantDomain: context.env.TenantDomain, token },
    { tenantId: context.entity.accountId },
    { slugs: [name.toLowerCase()] },
  );
  if (teams.length > 0)
    throw new HttpError({
      status: 422,
      type: "already_exists",
      message:
        context.entity.login +
        "/" +
        name +
        " is a team: teams and agents share an organization's names",
    });
}

/** Who made an agent, and its chain: the creator first, up to the root. */
interface Lineage {
  readonly creatorId: number;
  readonly chain: readonly number[];
}

/** Who asks for an agent: its creator, an agent or a person; or auth, for a site administrator or the acceptance interface. */
type MadeBy = "agent" | "person" | "auth";
/** Who makes an agent now: its lineage, and the token that does, recorded with it. */
interface Maker extends Lineage {
  /** The creator's personal token making it; null: none did. */
  readonly tokenId: string | null;
  /** When the agent's first token ends: with the one it's made on (endGivenBy); null: never. */
  readonly tokenEnd: number | null;
  /**
   * A site administrator's act: the most agents an owner may have, or its plan allows, doesn't refuse
   * it. Absent: the owner's or an agent's own, which they do.
   */
  readonly byAdmin?: true | undefined;
}

/** An owned agent made, with its first token when one was asked for. */
interface Made {
  readonly agent: Agents.Key;
  readonly chain: readonly number[];
  readonly token: Credential.TokenCreated | null;
}

/** A made agent with its first token, as POST /agents answers it. */
function withToken(made: Made, left: Agents.NamedView): Agents.Created {
  if (made.token === null) throw new Error("an agent made without its token");
  return {
    agent: made.agent,
    chain: made.chain,
    token: made.token,
    ...left,
  };
}

/** What a creation asked for, as it's kept with the agent (AgentsSql.setAsking). */
const askingOf = (
  body: Pick<
    Agents.CreateBody,
    "given" | "mayStart" | "models" | "effort" | "budget"
  >,
): string =>
  JSON.stringify([
    body.given,
    body.mayStart,
    body.models,
    body.effort,
    body.budget,
  ]);

/** Whether agent `accountId` of this owner's was made with exactly what `body` asks (1 R). */
const madeWith = (
  context: Account.Context,
  accountId: number,
  body: Parameters<typeof askingOf>[0],
): boolean => AgentsSql.selectAsking(context.sql, accountId) === askingOf(body);

/**
 * What a new agent's home is told it's given. An agent's gets what was asked, held there to what its maker has,
 * and everything its maker has where nothing was. An organization's, by a person, what they gave. A person's own
 * is given its roles on that person's credential instead, once it's made (AgentsNamedOps).
 */
function givenAtHome(
  owner: Account.Val,
  by: MadeBy,
  given: Given | null,
): Given | null {
  if (by === "agent") return given ?? { role: "admin", repos: "all" };
  return by === "person" && owner.type === "Organization" ? given : null;
}

/** auth's claim acting for the agent making another, for its tree. */
async function makerAccess(access: Account.ContextAccess, makerId: number) {
  const { env } = access.context;
  return {
    AccountDomain: env.AccountDomain,
    token: await signService({
      keys: env.SERVICE_KEYS,
      purpose: "tree",
      aud: ["auth"],
      acting: { for: makerId },
      rid: access.rid,
    }),
  };
}

/**
 * An agent's own Account checks, allots and records the child it's making (1). Refused, the name
 * taken for it just now is free again, so nothing is left of a creation that never began.
 */
async function startMaking(
  access: Account.ContextAccess,
  makerId: number,
  body: Agents.MakingBody,
  inserted: boolean,
): Promise<Agents.Making> {
  try {
    return await AgentsClient.startMaking(
      await makerAccess(access, makerId),
      { accountId: makerId },
      body,
    );
  } catch (error) {
    if (inserted && isRefusal(error))
      AgentsSql.deleteUnmade(access.context.sql, body.childId);
    throw error;
  }
}

/** A 4xx: nothing was done. Anything else may have happened before its answer was lost. */
const isRefusal = (error: unknown): boolean =>
  error instanceof HttpError && error.status >= 400 && error.status < 500;

/**
 * Not an agent that has been given a saved key, nor one above an agent that has: 403 `agent-has-keys`.
 * For a limited token replacing its tokens. Whoever holds the new one is that agent, and an agent can
 * start those below it and tell them what to do with their keys, which the limited token itself can't.
 * Every other way to an agent's token takes someone who can already do both. The agent's home says (1);
 * when it can't, nothing is replaced.
 */
async function requireNoKeys(
  access: Account.ContextAccess,
  agent: Account.BotDef & Account.ValFields,
): Promise<void> {
  const { env } = access.context;
  const keys = await TenantClient.agentKeys(
    {
      TenantDomain: env.TenantDomain,
      token: await signService({
        keys: env.SERVICE_KEYS,
        purpose: "reach",
        aud: ["repo"],
        acting: { for: agent.accountId },
        rid: access.rid,
      }),
    },
    { tenantId: agent.ownerId },
    agent.accountId,
  );
  const has = keys.repoIds.length + keys.accountIds.length > 0;
  if (!has && !keys.below) return;
  throw new HttpError({
    status: 403,
    type: "agent-has-keys",
    message:
      (has
        ? agent.login + " has been given a saved key"
        : "An agent under " + agent.login + " has been given a saved key") +
      ", so replacing its token takes an owner signed in to githost, not a limited token",
  });
}

/**
 * POST /tokens/replace: one new full token, shown once, in place of every credential the agent signed
 * in with; its children, roles and sessions stay. Its person owner or an owner of its
 * organization (its Tenant says, 1), on a full credential or the token that manages the
 * organization's agents, when the agent is in its reach. Never a session's token, nor the agent
 * itself. On a token, the new one ends no later than it does. A revoked or retired agent is 409: this never restores one. The agent is recorded under
 * the caller's token (their Account, 1) before anything changes, and its new version goes to
 * its home (1); undelivered, the new token is still answered, and the agent waits for it.
 */
async function replaceTokens(
  access: Account.ContextAccess,
  now: number,
): Promise<Agents.Replaced> {
  const { context, rid } = access;
  const agent = context.entity;
  if (agent.type !== "Bot") throw notAnAgent();
  AccountOps.requireNotSession(access);
  const within = AccountOps.agentsTokenOf(access, agent.ownerId);
  const principal = AccountOps.principalOf(access);
  if (
    principal === undefined ||
    principal.kind !== "user" ||
    // The token manages an organization's agents, never its person's own.
    ((within !== undefined || !AccountOps.isPersonOwner(access)) &&
      !(await AccountOps.isOrgOwner(access)))
  )
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "Only an agent's owner replaces its token",
    });
  if (within !== undefined) {
    await requireInReach(access, within);
    await requireNoKeys(access, agent);
  }
  const tokenId = tokenUsed(access);
  const end =
    tokenId === null
      ? null
      : await recordTokenAgent(access, principal.id, tokenId, agent.accountId);
  const { created, bumped } = await CredentialOps.replaceTokens(
    context,
    CredentialOps.giverOf(access, end),
    now,
  );
  if (bumped)
    await deliverStanding(access, "The token is replaced").catch(
      (error: unknown) => {
        // The new token is shown either way: a 503 would lose it, and the old ones are over.
        console.error(
          failureLine(`token replaced; its change is queued ${rid}`, error),
        );
      },
    );
  return { agent: selfKey(agent), token: created };
}

/** This agent as its owner's list names it. */
function selfKey(agent: Account.BotDef & Account.ValFields): Agents.Key {
  const slash = agent.login.indexOf("/");
  return {
    accountId: agent.accountId,
    ownerId: agent.ownerId,
    name: slash < 0 ? agent.login : agent.login.slice(slash + 1),
    login: agent.login,
    revoked: agent.revokedAt !== null,
  };
}

/** Record at `personId`'s Account (1) that their token issues `agentId` a token, and answer when theirs ends. */
async function recordTokenAgent(
  access: Account.ContextAccess,
  personId: number,
  tokenId: string,
  agentId: number,
): Promise<number | null> {
  const { context, rid } = access;
  const { endsAt } = await CredentialClient.addTokenAgent(
    {
      AccountDomain: context.env.AccountDomain,
      token: await signService({
        keys: context.env.SERVICE_KEYS,
        purpose: "tree",
        aud: ["auth"],
        acting: { for: personId },
        rid,
      }),
    },
    { accountId: personId },
    tokenId,
    { agentId },
  );
  return endsAt;
}

/**
 * Make an owned agent, or finish one the same creator's earlier attempt left half made. One an agent
 * makes is judged by that agent's own Account, which gives its chain (startMaking).
 */
async function makeOwned(
  access: Account.ContextAccess,
  body: Agents.CreateBody,
  lineage: Maker,
  now: number,
  firstToken: boolean,
  by: MadeBy = "auth",
): Promise<Made> {
  const { creatorId } = lineage;
  const { context, rid } = access;
  // A deleted organization's agents all stop, and none is added, whoever asks: one its own agent
  // makes before the stopping reaches it too (githost/githost#362).
  DeletionOps.refuseMaking(context);
  const owner = context.entity;
  const login = owner.login + "/" + body.name;
  let held = AgentsSql.selectLiveByName(context.sql, body.name);
  if (
    held !== undefined &&
    (held.made || held.placeholder || held.creatorId !== creatorId)
  )
    throw new HttpError({
      status: 422,
      type: "already_exists",
      message: login + " already exists",
    });
  const inserted = held === undefined;
  // Asked before anything is written: whoever may make an agent mayn't always give a secret. One an earlier
  // try left half made is given exactly what this one names, none included: that try may have named others.
  const secretsToken =
    body.secrets.length > 0 || (!inserted && owner.type === "User")
      ? await CodespacesOps.givingToken(
          access,
          by !== "agent" && body.secrets.length > 0,
        )
      : null;
  const give = async (names: readonly string[], id: number): Promise<void> => {
    if (secretsToken === null) return;
    await CodespacesClient.selectAgent(
      { KeysDomain: context.env.KeysDomain, token: secretsToken },
      { kind: "account", accountId: owner.accountId },
      id,
      names,
      by === "agent" ? creatorId : null,
      { actor: AuditActs.sentActorOf(access), home: null },
    );
  };
  if (held === undefined) {
    if (lineage.byAdmin !== true) requireRoom(context, null);
    if (AgentsSql.retiredNameHeld(context.sql, body.name))
      throw new HttpError({
        status: 422,
        type: "already_exists",
        message:
          login +
          " was a retired agent's name: a name isn't given to another agent",
      });
    if (lineage.byAdmin !== true)
      PlanOps.requireAgentRoom(
        context,
        AgentsSql.selectWorkingCount(context.sql),
      );
    if (owner.type === "Organization") await requireNoTeam(access, body.name);
    const accountId = await nextId(context);
    // After the await: the name may have been taken meanwhile.
    if (AgentsSql.selectLiveByName(context.sql, body.name) !== undefined)
      throw new HttpError({
        status: 422,
        type: "already_exists",
        message: login + " already exists",
      });
    held = AgentsSql.insertOwned(context.sql, {
      accountId,
      name: body.name,
      displayName: body.displayName ?? body.name,
      creatorId,
      createdAt: now,
      placeholder: false,
    });
  }
  const agentRef: Account.Ref = { accountId: held.accountId };
  let { chain } = lineage;
  let { models, effort } = body;
  let budgetId: number | undefined;
  let { tokenEnd } = lineage;
  // Where its first token comes from: a person here, as of now, when they were found to have the standing.
  let origin: Credential.Origin | null =
    by === "person" ? { by: creatorId, at: now } : null;
  if (by === "agent") {
    const making = await startMaking(
      access,
      creatorId,
      {
        childId: held.accountId,
        models: body.models,
        effort: body.effort,
        budget: body.budget,
        tokenId: tokenUsed(access),
      },
      inserted,
    );
    ({ chain, models, effort, budgetId, origin } = making);
    tokenEnd = CredentialOps.earlier(tokenEnd, making.tokenEndsAt);
  }
  // Before it exists, so one refused leaves no agent made without what was asked for.
  try {
    await give(body.secrets, held.accountId);
  } catch (error) {
    if (inserted && isRefusal(error)) {
      if (by === "agent")
        await AgentsClient.cancelMaking(
          await makerAccess(access, creatorId),
          { accountId: creatorId },
          String(held.accountId),
        );
      AgentsSql.deleteUnmade(context.sql, held.accountId);
    }
    throw error;
  }
  // What this attempt makes it with, kept until it's known to be what made it: one an earlier attempt left
  // constructed otherwise is never finished as this one's.
  const asking = askingOf(body);
  const asked = AgentsSql.selectAsking(context.sql, held.accountId);
  if (inserted || asked !== asking)
    AgentsSql.setAsking(context.sql, held.accountId, inserted ? asking : null);
  const construct = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "create",
    aud: ["auth"],
    acting: { for: owner.accountId },
    rid,
  });
  try {
    await AccountClient.createAccount(
      { AccountDomain: context.env.AccountDomain, token: construct },
      agentRef,
      {
        accountId: held.accountId,
        login,
        type: "Bot",
        name: held.displayName,
        ownerId: owner.accountId,
        given: givenAtHome(owner, by, body.given),
        models,
        effort,
        mayStart: body.mayStart,
        creatorId,
        chain,
        budget: body.budget,
        budgetId,
      },
    );
  } catch (error) {
    if (!(error instanceof HttpError && error.status === 409)) {
      // Refused: there's no account, so what its maker set aside for it comes back.
      if (by === "agent" && isRefusal(error)) {
        await AgentsClient.cancelMaking(
          await makerAccess(access, creatorId),
          { accountId: creatorId },
          String(held.accountId),
        );
        AgentsSql.deleteUnmade(context.sql, held.accountId);
        // Its secrets, too. An id is never used twice, so any left behind are nobody's: what's said is the refusal.
        await give([], held.accountId).catch(() => undefined);
      }
      throw error;
    }
    // An attempt that stopped partway constructed it, with what that attempt asked, not this body.
    if (!inserted && asked !== asking) {
      AgentsSql.setAsking(context.sql, held.accountId, asked);
      throw invalid(
        "An earlier attempt at " +
          login +
          (asked === null
            ? " stopped partway, and what it asked for isn't known: use another name"
            : " stopped partway, asked for with other repositories, limits or budget: ask for the same again, or use another name"),
      );
    }
  }
  AgentsSql.setAsking(context.sql, held.accountId, asking);
  // The directory's display index names it for the fronts:
  // an upsert, so a retried creation writes it again harmlessly.
  await putAgent(
    {
      reads: context.directory,
      expected: DIRECTORY_MIGRATIONS,
    },
    {
      id: held.accountId,
      ownerId: owner.accountId,
      name: body.name,
      makerId: creatorId,
    },
    now,
  );
  // The token it's made on, as it stands now, where a seal can be a minute old: one that has ended gives
  // none, and this one ends with it. Its creator's Account says: this one, or theirs (1), which records the
  // agent too. An agent's maker said already.
  if (lineage.tokenId !== null)
    tokenEnd = CredentialOps.earlier(
      tokenEnd,
      creatorId === owner.accountId
        ? CredentialOps.endToGive(context, lineage.tokenId, Date.now())
        : await recordTokenAgent(
            access,
            creatorId,
            lineage.tokenId,
            held.accountId,
          ),
    );
  // For its creator, who the token is recorded as made by (it ends if they leave its org).
  const presented = AccountOps.principalOf(access)?.credential;
  const token = firstToken
    ? await CredentialClient.issueToken(
        {
          AccountDomain: context.env.AccountDomain,
          token: await signService({
            keys: context.env.SERVICE_KEYS,
            purpose: "issue",
            aud: ["auth"],
            acting: { for: creatorId },
            rid,
          }),
        },
        agentRef,
        {
          ...FIRST_TOKEN,
          madeWith: presented?.kind ?? null,
          madeWithId: CredentialOps.madeWithIdOf(presented),
          origin,
          expires:
            tokenEnd === null
              ? { kind: "never" }
              : { kind: "at", at: tokenEnd },
        },
      )
    : null;
  // Its creator records the child a revoke reaches it through: here when the creator is the owner,
  // else at the creator's own Account (1), before it counts as made. An agent's maker recorded it
  // already: told again now it exists, a revoke that ran meanwhile reaches it.
  if (creatorId !== owner.accountId)
    await AgentsClient.addChild(
      await makerAccess(access, creatorId),
      { accountId: creatorId },
      { childId: held.accountId, tokenId: lineage.tokenId },
    );
  // Made: it counts among the owner's agents.
  const made = context.storage.transactionSync(() => {
    const marked = AgentsSql.markMade(context.sql, held.accountId);
    // It follows a revoke of its owner's that ran meanwhile, as a child told to another account does.
    if (creatorId === owner.accountId)
      TreeOps.recordChild(context, held.accountId, now);
    if (creatorId === owner.accountId && lineage.tokenId !== null)
      CredentialSql.insertTokenAgent(
        context.sql,
        lineage.tokenId,
        held.accountId,
        now,
      );
    // A walk for someone it answers to that ran meanwhile passed it by: it's asked now.
    if (owner.type === "Organization")
      AgentsLeftOps.made(
        context,
        held.accountId,
        new Set([...chain.slice(-1), ...(origin === null ? [] : [origin.by])]),
        now,
        Date.now(),
      );
    // Deleted while this was being made (it began before): the deletion's walk stops it too.
    if (owner.type === "Organization")
      DeletionOps.made(context, held.accountId, Date.now());
    return marked;
  });
  return { agent: keyOf(context.entity, made ?? held), chain, token };
}

/**
 * The body of a standing lost, at an organization or at one of its agents: {memberId, at}, 422 when
 * malformed.
 */
function parseStandingLost(body: unknown): Agents.MemberLeftBody {
  if (!AccountOps.isRecord(body)) throw invalid("Expected an object");
  const { memberId, at } = body;
  if (
    typeof memberId !== "number" ||
    !Number.isSafeInteger(memberId) ||
    memberId <= 0 ||
    typeof at !== "number" ||
    !Number.isSafeInteger(at)
  )
    throw invalid("memberId and at: an account id and a time");
  return { memberId, at };
}

/** POST /agents/by-admin's body, 422 when malformed. */
function parseAdminCreateBody(body: unknown): Agents.AdminCreateBody {
  if (!AccountOps.isRecord(body)) throw invalid("Expected an object");
  const { name, displayName, token } = body;
  if (typeof name === "string" && reservedAgentName(name))
    throw invalid(`invalid login: "${name}" is reserved`);
  if (typeof name !== "string" || !validAgentName(name))
    throw invalid(
      "name: letters, digits and single hyphens, at most 39, starting and ending with a letter or digit",
    );
  if (
    displayName !== null &&
    (typeof displayName !== "string" || displayName.length > Account.MAX_NAME)
  )
    throw invalid("displayName: null or at most " + Account.MAX_NAME);
  if (typeof token !== "boolean") throw invalid("token: true or false");
  return { name, displayName, token };
}

/**
 * POST /agents/by-admin (S(api, admin): a site administrator, whom api asked auth about): an agent
 * of this person's or organization's, given nothing, made by the owner itself, the root of its chain.
 */
async function makeByAdmin(
  access: Account.ContextAccess,
  body: Agents.AdminCreateBody,
  now: number,
): Promise<Agents.AdminMade> {
  const { entity: owner } = access.context;
  if (owner.type === "Bot")
    throw invalid("An agent's agents are made by its owner");
  const { agent, token } = await makeOwned(
    access,
    {
      name: body.name,
      displayName: body.displayName,
      budget: null,
      given: null,
      models: null,
      effort: null,
      mayStart: true,
      // Made by an administrator, it's given none of its person's secrets.
      secrets: [],
    },
    // No token of the owner's made it.
    {
      creatorId: owner.accountId,
      chain: [owner.accountId],
      tokenId: null,
      tokenEnd: null,
      byAdmin: true,
    },
    now,
    body.token,
  );
  return { agent, token };
}

/** POST /agents/placeholders' body: a name as an agent's, and the identity's time. 422 when malformed. */
function parsePlaceholderBody(
  body: unknown,
  now: number,
): Agents.PlaceholderBody {
  if (!AccountOps.isRecord(body)) throw invalid("Expected an object");
  const { name, createdAt } = body;
  if (typeof name === "string" && reservedAgentName(name))
    throw invalid(`invalid login: "${name}" is reserved`);
  if (typeof name !== "string" || !validAgentName(name))
    throw invalid(
      "name: letters, digits and single hyphens, at most 39, starting and ending with a letter or digit",
    );
  if (createdAt !== null && !(isId(createdAt) && createdAt <= now))
    throw invalid(
      "created_at: null, or a time in the past (shown as when it was made)",
    );
  return { name, createdAt };
}

/**
 * Who may make a placeholder here: an owner of the organization (its Tenant says, 1) on a
 * full credential or their token that manages its agents, never a session's; or one of its agents
 * rooted in an owner: its person still an owner (1), and it may start agents
 * (its Account, 1). Who it is, for the audit log.
 */
async function requirePlaceholderMaker(
  access: Account.ContextAccess,
): Promise<number> {
  const { context } = access;
  const org = context.entity;
  const principal = AccountOps.principalOf(access);
  if (org.type !== "Organization")
    throw invalid("Placeholders are an organization's");
  const refused = new HttpError({
    status: 403,
    type: "forbidden",
    message:
      "Only an owner of " +
      org.login +
      ", or one of its agents that may start agents, makes its placeholders",
  });
  if (principal === undefined) throw refused;
  if (principal.kind === "user") {
    AccountOps.requireNotSession(access);
    // A token: only one that manages this organization's agents (else 403 here).
    AccountOps.agentsTokenOf(access, org.accountId);
    if (
      !(await AccountOps.orgStandingOf(access, org.accountId, principal.id))
        .owner
    )
      throw refused;
    return principal.id;
  }
  if (principal.owner !== org.accountId) throw refused;
  AccountOps.requireFullCredential(access);
  const person = principal.chain.find(
    (id) => !isAgentId(id) && id !== org.accountId,
  );
  if (
    person === undefined ||
    !(await AccountOps.orgStandingOf(access, org.accountId, person)).owner
  )
    throw refused;
  const { mayStart } = await startsAt(access, principal.id);
  if (!mayStart) throw refused;
  return principal.id;
}

/**
 * POST /agents/placeholders: at an organization, an agent `org/name` for an identity from before
 * githost. Made already retired, so history can name it. It has no credential, no session, no budget and no role, and every path that could
 * revive or empower an agent refuses it, as it does any retired agent. A name a real agent has or
 * had (live or retired) is 409, naming it, so an importer maps to that one and no twin is made; a
 * placeholder there already is answered again (200, `created: false`). Its owner is its
 * creator and the root of its chain; who made it, and when, is in its audit log. Calls: the
 * maker's (1–2), an organization's team names (1), an id block (≤1), its construction (1), the directory's index
 * and its retirement there (2).
 */
async function makePlaceholder(
  access: Account.ContextAccess,
  raw: unknown,
  now: number,
): Promise<Agents.PlaceholderMade> {
  const { context } = access;
  const org = context.entity;
  const body = parsePlaceholderBody(raw, now);
  const by = await requirePlaceholderMaker(access);
  const login = org.login + "/" + body.name;
  const taken = (agent: AgentsSql.Owned, live: boolean): HttpError =>
    new HttpError({
      status: 409,
      type: "already_exists",
      message:
        login +
        (live ? " is an agent" : " was an agent") +
        " (id " +
        String(agent.accountId) +
        "): map to it, since a placeholder never takes a real agent's name",
    });
  const retired = AgentsSql.selectRetiredByName(context.sql, body.name);
  if (retired !== undefined) {
    if (!retired.placeholder) throw taken(retired, false);
    return { agent: keyOf(org, retired), created: false };
  }
  let held = AgentsSql.selectLiveByName(context.sql, body.name);
  // Live: a real agent (409), or a placeholder a call that stopped partway left, finished here.
  if (held !== undefined && !held.placeholder) throw taken(held, true);
  if (held === undefined) {
    await requireNoTeam(access, body.name);
    const accountId = await nextId(context);
    // After the awaits: the name may have been taken meanwhile.
    const live = AgentsSql.selectLiveByName(context.sql, body.name);
    const meanwhile =
      live ?? AgentsSql.selectRetiredByName(context.sql, body.name);
    if (meanwhile !== undefined) {
      if (!meanwhile.placeholder) throw taken(meanwhile, meanwhile === live);
      held = meanwhile;
    } else
      held = AgentsSql.insertOwned(context.sql, {
        accountId,
        name: body.name,
        displayName: body.name,
        creatorId: org.accountId,
        // The identity's time, as its own Account shows it.
        createdAt: body.createdAt ?? now,
        placeholder: true,
      });
  }
  if (held.made) return { agent: keyOf(org, held), created: false };
  const agentRef: Account.Ref = { accountId: held.accountId };
  try {
    await AccountClient.createAccount(
      {
        AccountDomain: context.env.AccountDomain,
        token: await signService({
          keys: context.env.SERVICE_KEYS,
          purpose: "create",
          aud: ["auth"],
          acting: { for: org.accountId },
          rid: access.rid,
        }),
      },
      agentRef,
      {
        accountId: held.accountId,
        login,
        type: "Bot",
        name: held.displayName,
        ownerId: org.accountId,
        given: null,
        models: null,
        effort: null,
        // Made retired: it never starts anything.
        mayStart: false,
        creatorId: org.accountId,
        chain: [org.accountId],
        budget: null,
        placeholder: { createdAt: body.createdAt ?? now, by },
      },
    );
  } catch (error) {
    // Constructed by an earlier attempt: only this owner makes this id, and only as a placeholder.
    if (!(error instanceof HttpError && error.status === 409)) throw error;
  }
  const writer = {
    reads: context.directory,
    expected: DIRECTORY_MIGRATIONS,
  };
  // Named in the directory's index, and retired there: a front resolves its name for history only.
  await putAgent(
    writer,
    {
      id: held.accountId,
      ownerId: org.accountId,
      name: body.name,
      makerId: org.accountId,
      placeholder: true,
    },
    body.createdAt ?? now,
  );
  await markAgent(writer, held.accountId, {
    revoked: false,
    retired: true,
    makerId: org.accountId,
    at: now,
  });
  const made = AgentsSql.markPlaceholderMade(context.sql, held.accountId, now);
  return {
    agent: keyOf(
      org,
      made ?? AgentsSql.selectOwned(context.sql, held.accountId) ?? held,
    ),
    created: true,
  };
}

/**
 * Who may list the owner's agents: the owner itself (or a front acting on it), and at an
 * organization any of its members, as its Tenant says (1).
 */
async function requireOwnerReader(
  access: Account.ContextAccess,
): Promise<OwnerReader> {
  if (AccountOps.isSelf(access)) return "self";
  const { context } = access;
  const principal = AccountOps.principalOf(access);
  // A person, by hand or through their connector, which acts as them.
  if (
    context.entity.type !== "Organization" ||
    principal === undefined ||
    principal.kind === "agent"
  )
    throw forbidden();
  const standing = await AccountOps.orgStandingOf(
    access,
    context.entity.accountId,
    principal.id,
  );
  if (!standing.member) throw forbidden();
  return standing;
}

/** Who reads an owner's agents: the owner itself, or a member of its organization, and whether an owner. */
type OwnerReader =
  | "self"
  | { readonly owner: boolean; readonly member: boolean };

/** GET /agents?after=&limit=: a page of the owner's agents by name; with ?state=, those that can work or the revoked. */
async function listAgents(
  access: Account.ContextAccess,
  params: URLSearchParams,
): Promise<Agents.Page> {
  // ?creator= narrows the page to the agents one account made: the owner may ask it of anyone, and
  // a creator (an agent, or an organization's member) of itself.
  const creatorText = params.get("creator");
  const creatorId = creatorText === null ? null : Number(creatorText);
  if (
    creatorId !== null &&
    (!Number.isSafeInteger(creatorId) || creatorId <= 0)
  )
    throw invalid("creator: an account id");
  const reader =
    creatorId === null || AccountOps.principalOf(access)?.id !== creatorId
      ? await requireOwnerReader(access)
      : null;
  const { context } = access;
  const limit = limitOf(params);
  const state = params.get("state");
  if (state !== null) {
    if (state !== "active" && state !== "revoked")
      throw invalid("state: active or revoked");
    if (creatorId !== null) throw invalid("state: not with creator");
    const some = AgentsSql.pageByState(
      context.sql,
      state === "revoked",
      params.get("after"),
      limit,
    );
    const shown = some.slice(0, limit);
    const counts = AgentsSql.selectByState(context.sql);
    return {
      agents: await listedOf(access, reader, shown),
      next: some.length > limit ? (shown.at(-1)?.name ?? null) : null,
      total: counts[state],
      counts,
    };
  }
  const skip = skipParam({ searchParams: params });
  const rows = AgentsSql.pageOwned(
    context.sql,
    params.get("after"),
    limit,
    creatorId,
    skip,
  );
  const page = rows.slice(0, limit);
  return {
    agents: await listedOf(access, reader, page),
    next: rows.length > limit ? (page.at(-1)?.name ?? null) : null,
    total:
      creatorId === null
        ? AgentsSql.selectLiveCount(context.sql)
        : AgentsSql.selectCreatedCount(context.sql, creatorId),
  };
}

/** How many of an owner's agents finding one by name looks through. */
const NAMED_WITHIN = 2_000;

/** GET /tree/named?part=&limit=: the owner's agents with `part` anywhere in their name, revoked ones too. */
async function listNamed(
  access: Account.ContextAccess,
  params: URLSearchParams,
): Promise<Agents.Named> {
  const reader = await requireOwnerReader(access);
  const part = (params.get("part") ?? "").trim().toLowerCase();
  if (part === "" || part.length > 200)
    throw invalid("part: 1 to 200 characters");
  const limit = limitOf(params);
  const { sql } = access.context;
  const { active, revoked } = AgentsSql.selectByState(sql);
  // Those that can work first, then as many of the revoked as there's room to look through.
  const left = Math.max(0, NAMED_WITHIN - active);
  const near = (name: string): number =>
    name === part ? 0 : name.startsWith(part) ? 1 : 2;
  const found = [false, true]
    .flatMap((gone) =>
      AgentsSql.selectNamed(sql, gone, part, gone ? left : NAMED_WITHIN).map(
        (a) => ({ ...a, gone, near: near(a.nameLc) }),
      ),
    )
    .toSorted((a, b) => {
      if (a.near !== b.near) return a.near - b.near;
      if (a.gone !== b.gone) return a.gone ? 1 : -1;
      // box-2 before box-10.
      if (a.nameLc.length !== b.nameLc.length)
        return a.nameLc.length - b.nameLc.length;
      return a.nameLc < b.nameLc ? -1 : 1;
    });
  const page = AgentsSql.selectListings(
    sql,
    found.slice(0, limit).map((a) => a.accountId),
  );
  return {
    agents: await listedOf(access, reader, page),
    total: found.length,
    within: active + revoked > NAMED_WITHIN ? NAMED_WITHIN : null,
  };
}

/** A page's size from ?limit=: DEFAULT_PAGE, at most MAX_PAGE. What it reads is held to it (the route's `each`). */
function limitOf(params: URLSearchParams): number {
  const limitText = params.get("limit");
  const limit = limitText === null ? DEFAULT_PAGE : Number(limitText);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PAGE)
    throw invalid("limit: 1 to " + MAX_PAGE);
  countItems(limit);
  return limit;
}

/**
 * Each agent of a page as the owner's list shows it: where the tree has it (here), and its state as
 * its home Tenant's listing row keeps it, whether its chain's head left the org included (1 call for
 * the page, S(auth, listing)). An agent the Tenant has no row for yet shows no run, spend or stop.
 */
async function listedOf(
  access: Account.ContextAccess,
  reader: OwnerReader | null,
  page: readonly AgentsSql.Listing[],
): Promise<Agents.Listed[]> {
  const { context } = access;
  const principal = AccountOps.principalOf(access);
  // What it spends and why it's stopped go with its words: the owner, an organization's owner, itself
  // and its chain, whose person isn't on the path and is the row's `headId`, while they're a member.
  const readsState = (
    path: string,
    row: TenantClient.Listing.Listed | undefined,
  ): boolean =>
    reader === "self" ||
    (reader !== null && reader.owner && principal?.kind === "user") ||
    (principal !== undefined &&
      (CreatorPath.idsOf(path).includes(principal.id) ||
        (row !== undefined &&
          row.headId === principal.id &&
          !row.creatorLeft)));
  const rows = await homeRows(
    access,
    context.entity.accountId,
    page.map((agent) => agent.accountId),
  );
  const { words } = readingOf(access);
  return page.map((agent) => {
    const row = rows.get(agent.accountId);
    const reads = readsState(agent.path, row);
    const stop = reads ? (row?.stop ?? null) : null;
    const spend = reads ? (row?.spend ?? null) : null;
    const unavailable =
      !reads && row !== undefined && TenantClient.Listing.isHeld(row);
    return {
      key: keyOf(context.entity, agent),
      displayName: agent.displayName,
      createdAt: agent.createdAt,
      creatorId: agent.creatorId,
      creatorLeft: reads && (row?.creatorLeft ?? false),
      session:
        row === undefined
          ? { state: "none", since: null, session: null }
          : TenantClient.Listing.runTo(row.run, reads, unavailable),
      usage: null,
      budget:
        spend === null
          ? null
          : {
              budget: spend.budget,
              spent: spend.spent,
              allotted: spend.allotted,
              unpriced: [],
              exhaustedAt: spend.exhaustedAt,
            },
      spendWithheld: !reads,
      unavailable,
      // One in words (Session.goalKey's `"…"`); its front judges one that names a repository.
      goal:
        words || row?.goal?.startsWith('"') !== true
          ? (row?.goal ?? null)
          : null,
      stop:
        words || stop === null ? stop : TenantClient.Listing.stopUnsaid(stop),
      // A service or nobody signed in is no reader the machine is told to: 0 is nobody's id.
      asks:
        !reads || row === undefined
          ? null
          : TenantClient.Listing.asksHeardBy(
              row.asks,
              principal?.id ?? 0,
              context.entity.type === "Organization"
                ? context.entity.accountId
                : null,
              // What it was asked isn't said here, to anybody.
              false,
            ),
      changedAt: row?.changedAt ?? 0,
      readyForYou: reads && (row?.readyForYou ?? false),
      path: agent.path,
      depth: agent.depth,
      created: agent.created,
    };
  });
}

/** The home Tenant's listing rows of `ids` (`ownerId`'s agents), by id: one call, none for none. */
async function homeRows(
  access: Account.ContextAccess,
  ownerId: number,
  ids: readonly number[],
): Promise<ReadonlyMap<number, TenantClient.Listing.Listed>> {
  if (ids.length === 0) return new Map();
  const { env } = access.context;
  const token = await signService({
    keys: env.SERVICE_KEYS,
    purpose: "listing",
    aud: ["repo"],
    acting: { for: ownerId },
    rid: access.rid,
  });
  const { agents } = await TenantClient.listingRows(
    { TenantDomain: env.TenantDomain, token },
    { tenantId: ownerId },
    ids,
  );
  return new Map(agents.map((a) => [a.accountId, a]));
}

const TREE_DEPTH = 4;
const MAX_TREE_DEPTH = 8;

/**
 * GET /agents?tree=1&under=&depth=&after=&limit=: the agents below `under` (an account id), or
 * every agent from the top, nested: depth first by name, each with its depth and how many it made,
 * `depth` levels down (default 4, at most 8) and a page of `limit` at a time; `next` continues.
 * `state=active` leaves the revoked out, and its first page says how many (githost#1178).
 * The owner's readers may ask it of anyone, and an account of itself or of an agent below it.
 */
async function listTree(
  access: Account.ContextAccess,
  params: URLSearchParams,
): Promise<Agents.TreePage> {
  const { context } = access;
  const underText = params.get("under");
  const under = underText === null ? null : Number(underText);
  if (under !== null && (!Number.isSafeInteger(under) || under <= 0))
    throw invalid("under: an account id");
  const principal = AccountOps.principalOf(access);
  const me = principal?.id;
  const reader =
    under === null ||
    me === undefined ||
    (me !== under && !AgentsSql.isBelow(context.sql, under, me))
      ? await requireOwnerReader(access)
      : null;
  // Whether the caller made an agent, or one above it: its maker comes before it on the page, so this is
  // read once for each maker that isn't on it.
  const mine = new Map<number, boolean>();
  const isMine = (r: AgentsSql.InTree, caller: number): boolean => {
    let made = r.creatorId === caller || mine.get(r.creatorId);
    if (made === undefined) {
      made = AgentsSql.isBelow(context.sql, r.creatorId, caller);
      mine.set(r.creatorId, made);
    }
    mine.set(r.accountId, made);
    return made;
  };
  // Whether the caller may start one, as StopOps.standingOf would judge it, from what's read here.
  const mayStart = (r: AgentsSql.InTree): boolean => {
    if (principal === undefined) return false;
    if (principal.kind === "agent") return isMine(r, principal.id);
    if (reader === "self") return true;
    if (reader === null) return false;
    return reader.owner || (reader.member && r.top === principal.id);
  };
  const depthText = params.get("depth");
  const depth = depthText === null ? TREE_DEPTH : Number(depthText);
  if (!Number.isSafeInteger(depth) || depth < 1 || depth > MAX_TREE_DEPTH)
    throw invalid("depth: 1 to " + String(MAX_TREE_DEPTH));
  const state = params.get("state");
  if (state !== null && state !== "active") throw invalid("state: active");
  const after = params.get("after");
  const limit = limitOf(params);
  const rows = AgentsSql.pageTree(
    context.sql,
    under,
    depth,
    after,
    limit,
    state === "active",
  );
  const page = rows.slice(0, limit);
  const listed = await listedOf(
    access,
    reader,
    page.map((r) => ({ ...r, created: r.children })),
  );
  const byId = new Map(listed.map((l) => [l.key.accountId, l]));
  return {
    agents: page.flatMap((r) => {
      const one = byId.get(r.accountId);
      // What it's on: the viewer may not read its repository (AgentsInTree), in `goal`.
      return one === undefined
        ? []
        : [
            {
              ...one,
              depth: r.depth,
              children: r.children,
              mayStart: mayStart(r),
            },
          ];
    }),
    next: rows.length > limit ? (page.at(-1)?.path ?? null) : null,
    ...(state === "active" && after === null
      ? { revoked: AgentsSql.countRevokedBelow(context.sql, under, depth) }
      : {}),
  };
}

/** GET /agents/:name: the live agent the name names. Anything else is the one 404. */
function resolveAgent(access: Account.ContextAccess, name: string): Agents.Key {
  const agent = AgentsSql.selectLiveByName(access.context.sql, name);
  if (agent === undefined || !agent.made)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  return keyOf(access.context.entity, agent);
}

/**
 * GET /tree's cascade (TreeState): a retirement's hand-back while it runs (its work too), else a revocation running
 * through this account's children. One with no children has nobody to go through (githost#916).
 */
function cascadeOf(
  sql: SqlStorage,
  retiredAt: number | null,
): Agents.Cascade | null {
  const state = TreeSql.selectState(sql);
  if ((state.retirePhase !== null || state.workPending) && retiredAt !== null)
    return {
      kind: "retire",
      startedAt: retiredAt,
      phase: state.retirePhase === "children" ? "children" : "work",
      childrenMoved: state.moved,
      // Its repositories, then its issues and pull requests.
      itemsHanded: state.handed + state.workHanded,
    };
  return state.cascadeAt === null || !TreeSql.hasChildren(sql)
    ? null
    : { kind: "revoke", startedAt: state.cascadeAt, revoked: state.reached };
}

const isId = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0;

/** PUT /agents/listed's body: the agent's row, as of `at` (its clock). */
function parseListedMark(body: unknown): Agents.ListedMark {
  if (!AccountOps.isRecord(body)) throw invalid("Expected an object");
  const { revoked, retired, creatorId, at } = body;
  if (typeof revoked !== "boolean") throw invalid("revoked: a boolean");
  if (typeof retired !== "boolean") throw invalid("retired: a boolean");
  if (!isId(creatorId)) throw invalid("creatorId: the agent's creator, by id");
  if (!isId(at))
    throw invalid("at: the agent's time of the mark, in milliseconds");
  return { revoked, retired, creatorId, at };
}

/**
 * An owner has room for one more agent that can work, under this githost's limit: 422 `too_many_agents` otherwise.
 * `back`: the revoked one that would come back, which isn't counted even where this list hasn't heard it's revoked.
 */
function requireRoom(context: Account.Context, back: number | null): void {
  const most = CapsOps.capOf(context, "agents");
  if (othersWorking(context, back) < most) return;
  const { login } = context.entity;
  throw new HttpError({
    status: 422,
    type: "too_many_agents",
    message:
      login +
      " has " +
      String(most) +
      " agents, as many as one owner may on this githost: retire one first" +
      (back === null ? "" : ", then restore this one") +
      ", or ask a site administrator to raise the limit for " +
      login,
  });
}

/** How many of the owner's agents can work, `back` (never a retired one) left out. */
function othersWorking(context: Account.Context, back: number | null): number {
  const count = AgentsSql.selectWorkingCount(context.sql);
  const own =
    back === null ? undefined : AgentsSql.selectOwned(context.sql, back);
  return own?.revokedAt === null ? count - 1 : count;
}

/**
 * GET /tree/room, at the owner: whether the revoked agent auth acts for may come back, under the owner's limits. Two
 * asked at once may both come back at the last place: nothing is held for either, and the next one is refused.
 */
function requireRoomBack(access: Account.ContextAccess): void {
  const { caller, context } = access;
  if (
    caller.kind !== "claims" ||
    caller.opened.iss !== "auth" ||
    caller.opened.claims.kind !== "service" ||
    caller.opened.claims.acting.kind !== "for"
  )
    throw forbidden();
  const back = caller.opened.claims.acting.id;
  requireRoom(context, back);
  PlanOps.requireAgentRoom(context, othersWorking(context, back));
}

/**
 * PUT /agents/listed, at the owner: the agent auth acts for marks its row in the owner's list (its
 * tree/step saga). The directory's row takes the mark first (1: revoked or live again, and a
 * retirement, ordered by the mark's time), so a front never resolves a retired name to it again
 * and the administrators' list says when it's revoked; then the name is freed here. An older mark than the last changes nothing; an agent
 * the owner hasn't made is 404.
 */
async function markListed(
  access: Account.ContextAccess,
  mark: Agents.ListedMark,
): Promise<Agents.ListedMarked> {
  const { caller, context } = access;
  if (
    caller.kind !== "claims" ||
    caller.opened.iss !== "auth" ||
    caller.opened.claims.kind !== "service" ||
    caller.opened.claims.acting.kind !== "for"
  )
    throw forbidden();
  const agentId = caller.opened.claims.acting.id;
  const notFound = (): HttpError =>
    new HttpError({ status: 404, type: "not-found", message: "Not Found" });
  if (AgentsSql.selectOwned(context.sql, agentId) === undefined)
    throw notFound();
  await markAgent(
    {
      reads: context.directory,
      expected: DIRECTORY_MIGRATIONS,
    },
    agentId,
    {
      revoked: mark.revoked,
      retired: mark.retired,
      makerId: mark.creatorId,
      at: mark.at,
    },
  );
  const marked = context.storage.transactionSync(() => {
    const m = AgentsSql.markListed(context.sql, agentId, mark);
    // Those below a moved agent follow it a page at a time, on this owner's queue.
    if (m !== undefined && m !== false && m.repath !== null)
      QueueSql.enqueue(
        context.sql,
        { type: "agents/repath", ...m.repath },
        { priority: Queue.PRIORITY_BACKGROUND },
      );
    return m;
  });
  if (marked === undefined) throw notFound();
  return { applied: marked !== false };
}

export {
  parseStandingLost,
  recordTokenAgent,
  replaceTokens,
  requireMayStart,
  requireRoomBack,
  requireStartsSetter,
  putStarts,
  requireLimitsWithin,
  startsAt,
  startsOf,
  getStarts,
  giveRepositories,
  parseLimits,
  parseGiven,
  parseStartsBody,
  requireStartsAgents,
  requireStartsNow,
  requireChoiceWithin,
  requireManager,
  recordChoice,
  requireInReach,
  selfKey,
  tokenUsed,
  bumpVersion,
  requireFreshSeal,
  construct,
  deliverStanding,
  ACCEPTANCE_ORG_ID,
  createAcceptanceAgent,
  createAgent,
  makeOwned,
  madeWith,
  makeByAdmin,
  parseAdminCreateBody,
  makePlaceholder,
  listAgents,
  listNamed,
  listTree,
  markListed,
  parseListedMark,
  parseAcceptanceAgentBody,
  parseAgentCreateBody,
  resolveAgent,
  getTree,
  sealVersion,
};
