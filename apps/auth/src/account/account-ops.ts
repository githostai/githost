// The account aspect's ops: construction, the profile, and the
// caller checks every aspect's routes share. A check reads who is asking from the opened claims,
// never from a field of the request; authority (an administrator, an owner) is read from rows: this
// Account's, or the caller's own Account's, asked by auth.
import {
  actsAsPerson,
  MAX_CLAIMS_CHAIN,
  type Principal,
  type Token as ClaimsToken,
} from "@githost/lib/claims";
import { setSiteAdmin } from "@githost/directory/accounts";
import { DIRECTORY_MIGRATIONS } from "@githost/directory/schema";
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import * as AuditActs from "../audit/audit-acts.ts";
import { knownZone } from "@githost/lib/known-zone";
import { HttpError } from "@githost/lib/http-error";
import type { Env } from "../cloudflare.ts";
import * as KeysWritten from "@githost/lib/keys-written";
import * as InboxClient from "@githost/repo/inbox";
import * as TenantClient from "@githost/repo/tenant";
import { signInRequired } from "../route-guard.ts";
import { signService } from "../sign.ts";
import * as StreamOps from "../stream/stream-ops.ts";
import * as SignInD1 from "../signin/signin-d1.ts";
import type * as Client from "../client.ts";
import type * as Account from "./account.ts";
import * as AgentsOps from "../agents/agents-ops.ts";
import * as Budget from "../budget/budget.ts";
import * as AccountClient from "./account-client.ts";
import * as AccountSql from "./account-sql.ts";
import * as ConnectorSql from "../connector/connector-sql.ts";
import * as CredentialSql from "../credential/credential-sql.ts";
import * as TokenRunnersOps from "../credential/token-runners-ops.ts";
import { MAX_BIO, MAX_NAME } from "./account.ts";
import {
  ACCEPTANCE_AGENTS,
  validAcceptanceLogin,
  validAccountLogin,
} from "./names.ts";

const FORBIDDEN_SELF = (): HttpError =>
  new HttpError({
    status: 403,
    type: "forbidden",
    message: "Only the account itself",
  });

const FORBIDDEN = (): HttpError =>
  new HttpError({ status: 403, type: "forbidden", message: "Not allowed" });

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** A request's JSON body, as unknown: 400 when it doesn't parse. */
async function readJson(request: Request | Response): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new HttpError({
      status: 400,
      type: "bad_json",
      message: "The body isn't JSON",
    });
  }
}

/** A JSON response. */
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * The principal a caller is, or acts on: a principal seal's claims, or a service claim's `on` seal.
 * Undefined for anyone else (anonymous, a raw credential, a runner, a service acting for an id).
 */
function principalOf(access: Account.ContextAccess): Principal | undefined {
  const { caller } = access;
  if (caller.kind !== "claims") return undefined;
  const { claims } = caller.opened;
  const named =
    claims.kind === "service" && claims.acting.kind === "on"
      ? claims.acting.claims
      : claims;
  // A runner or a job is a machine on a repository's behalf, never a principal here.
  if (named.kind === "user" || named.kind === "agent") return named;
  return undefined;
}

/** Is the caller this account itself? A connector acts for its owner, as that person. */
function isSelf(access: Account.ContextAccess): boolean {
  return principalOf(access)?.id === access.context.entity.accountId;
}

/** Is the caller this agent's owner, a person? (An organization's owners are its Tenant's to say.) */
function isPersonOwner(access: Account.ContextAccess): boolean {
  const { entity } = access.context;
  const principal = principalOf(access);
  return (
    principal !== undefined &&
    principal.kind === "user" &&
    entity.type === "Bot" &&
    principal.id === entity.ownerId
  );
}

/**
 * Is the caller a person who owns the organization that owns this agent? Its Tenant says (1 call);
 * false at once for anything but an agent and a signed-in person other than its owner, so a check
 * that settles nearer never pays for it.
 */
async function isOrgOwner(access: Account.ContextAccess): Promise<boolean> {
  const { entity } = access.context;
  const principal = principalOf(access);
  if (
    entity.type !== "Bot" ||
    principal === undefined ||
    principal.kind !== "user" ||
    principal.id === entity.ownerId
  )
    return false;
  return (await orgStandingOf(access, entity.ownerId, principal.id)).owner;
}

/** `ask`, or what it already answered in this request where the read keeps answers (ContextAccess.asked). */
function askOnce<T>(
  access: Pick<Account.ContextAccess, "context" | "rid" | "asked">,
  question: string,
  ask: () => Promise<T>,
): Promise<T> {
  const { asked } = access;
  if (asked === undefined) return ask();
  const before = asked.get(question);
  // Each question has one asker, so one type.
  if (before !== undefined) return before as Promise<T>;
  const answer = ask();
  asked.set(question, answer);
  return answer;
}

/** What `id` is in the organization `orgId` now: its Tenant says (1 call). */
function orgStandingOf(
  access: Pick<Account.ContextAccess, "context" | "rid" | "asked">,
  orgId: number,
  id: number,
): Promise<OrgStanding> {
  return askOnce(access, `standing:${String(orgId)}:${String(id)}`, () =>
    askOrgStanding(access, orgId, id),
  );
}

interface OrgStanding {
  readonly owner: boolean;
  readonly member: boolean;
}

async function askOrgStanding(
  access: Pick<Account.ContextAccess, "context" | "rid">,
  orgId: number,
  id: number,
): Promise<OrgStanding> {
  const { context } = access;
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "members",
    aud: ["repo"],
    acting: { for: id },
    rid: access.rid,
  });
  const which = await TenantClient.membersWhich(
    { TenantDomain: context.env.TenantDomain, token },
    { tenantId: orgId },
    { ids: [id] },
  );
  return {
    owner: which.owners.includes(id),
    member: which.members.includes(id),
  };
}

/** Which of `ids` own organization `orgId`, and which are its members, in one call to its Tenant. */
async function orgStandingsOf(
  access: Account.ContextAccess,
  orgId: number,
  ids: readonly number[],
): Promise<{
  readonly owners: ReadonlySet<number>;
  readonly members: ReadonlySet<number>;
}> {
  if (ids.length === 0) return { owners: new Set(), members: new Set() };
  const { context } = access;
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "members",
    aud: ["repo"],
    acting: { for: context.entity.accountId },
    rid: access.rid,
  });
  const which = await TenantClient.membersWhich(
    { TenantDomain: context.env.TenantDomain, token },
    { tenantId: orgId },
    { ids: [...ids] },
  );
  return { owners: new Set(which.owners), members: new Set(which.members) };
}

/**
 * Is the caller in this agent's chain (its creator, or one above), and still entitled to it? A
 * person in an organization's agent's chain counts only while they're a member of the
 * organization (its Tenant says, 1): someone removed keeps nothing over the agents they made
 * there, nor through a connector acting for them, which carries their id. The person owner of a
 * person's agent needs no call, nor does an agent in the chain, whose own revocation or
 * retirement ends what it may do.
 */
async function isChainMember(
  access: Account.ContextAccess,
  chain: readonly number[],
): Promise<boolean> {
  const { entity } = access.context;
  const principal = principalOf(access);
  if (
    entity.type !== "Bot" ||
    principal === undefined ||
    !chain.includes(principal.id)
  )
    return false;
  if (principal.kind === "agent" || principal.id === entity.ownerId)
    return true;
  return (await orgStandingOf(access, entity.ownerId, principal.id)).member;
}

/**
 * Is the caller a site administrator? A person only, read from their own Account's row (the seal
 * never says): itself when it's this one, else one call to theirs.
 */
async function isSiteAdmin(access: Account.ContextAccess): Promise<boolean> {
  const principal = principalOf(access);
  // An administrator's authority goes only with the person themselves (actsAsPerson): a fine-grained
  // token of theirs is as narrow as it says, never an administrator's.
  if (principal === undefined || !actsAsPerson(principal)) return false;
  return await isSiteAdminId(access, principal.id);
}

/**
 * Let the caller through as a site administrator, where nothing nearer did: isSiteAdmin, noted on the request, so
 * what they change is marked theirs as one, and whoever it's about is told (githost#766). Ask it last, for a change.
 * isSiteAdmin is for a read, or to know.
 */
async function letInAsAdmin(access: Account.ContextAccess): Promise<boolean> {
  const yes = await isSiteAdmin(access);
  if (yes) access.admitted.onlyAsAdmin = true;
  return yes;
}

/** Whether account `id` is a site administrator: this one's row, else one call to theirs. */
async function isSiteAdminId(
  access: Account.ContextAccess,
  id: number,
): Promise<boolean> {
  const { context } = access;
  if (id === context.entity.accountId) return context.entity.siteAdmin;
  return askOnce(access, `site-admin:${String(id)}`, () =>
    askSiteAdmin(access, id),
  );
}

async function askSiteAdmin(
  access: Account.ContextAccess,
  id: number,
): Promise<boolean> {
  const { context, rid } = access;
  const answer = await AccountClient.getSiteAdmin(
    await adminAccess(context, rid, id),
    { accountId: id },
  );
  return answer.siteAdmin;
}

/** auth's own claim at account `id`, for what it asks and tells there of their administering the site. */
async function adminAccess(
  context: Account.Context,
  rid: string,
  id: number,
): Promise<Client.AccountAccess> {
  return {
    AccountDomain: context.env.AccountDomain,
    token: await signService({
      keys: context.env.SERVICE_KEYS,
      purpose: "site-admin",
      aud: ["auth"],
      acting: { for: id },
      rid,
    }),
  };
}

/**
 * How account `id` stands behind a token it made here for a stand-in, on its own token `tokenId` (null: signed
 * in): their own Account says (1). One that's gone stands behind nothing.
 */
async function standingBehind(
  context: Account.Context,
  id: number,
  tokenId: string | null,
): Promise<Account.SiteAdminView> {
  const rid = crypto.randomUUID();
  return await AccountClient.getSiteAdmin(
    await adminAccess(context, rid, id),
    { accountId: id },
    tokenId ?? undefined,
  ).catch((error: unknown) => {
    if (error instanceof HttpError && error.status === 404)
      return { siteAdmin: false, acts: false };
    throw error;
  });
}

function parseStandInToken(body: unknown): Account.StandInToken {
  if (isRecord(body)) {
    const { accountId, login, tokenId, expiresAt } = body;
    const cause = Audit.parseCause(body["cause"]);
    if (
      isId(accountId) &&
      typeof login === "string" &&
      typeof tokenId === "string" &&
      (expiresAt === null || typeof expiresAt === "number") &&
      cause !== null
    )
      return { accountId, login, tokenId, expiresAt, cause };
  }
  throw invalid("Expected {accountId, login, tokenId, expiresAt, cause}");
}

/** At the administrator's Account: their audit log's entry for a token they made a stand-in. */
function recordStandInToken(
  context: Account.Context,
  made: Account.StandInToken,
  now: number,
): void {
  const { accountId, login, tokenId, expiresAt, cause } = made;
  const who = { kind: "account", id: accountId } as const;
  AuditActs.act(
    context,
    {
      actor: { by: cause.by, through: cause.through, login: null },
      now,
      admin: cause.admin,
      act: cause.act,
      reason: cause.reason,
    },
    () => {
      AuditSql.entry(context.sql, {
        what: "token",
        who,
        on: who,
        before: null,
        after: { token: tokenId, login, full: true, expiresAt },
      });
    },
  );
}

/**
 * Whether the caller makes this stand-in a token (githost#747): a site administrator themselves, signed in or on
 * their full-access token (their Account, 1), and never through an app they connected, whose end wouldn't reach it.
 */
async function givesStandIn(access: Account.ContextAccess): Promise<boolean> {
  return (
    access.context.entity.standIn &&
    !isSelf(access) &&
    principalOf(access)?.credential.kind !== "connector" &&
    (await letInAsAdmin(access))
  );
}

/** The caller is this account itself: 403 otherwise. */
function requireSelf(access: Account.ContextAccess): Principal {
  const principal = principalOf(access);
  if (principal === undefined || !isSelf(access)) throw FORBIDDEN_SELF();
  return principal;
}

/**
 * Not a session's principal (an agent's runner-held `a` token, which ends with its session): what
 * outlasts a session (a token made, rotated or revoked; the account's own profile) is never done
 * by one, or a session could mint a credential that outlives it. 403 otherwise.
 */
function requireNotSession(access: Account.ContextAccess): void {
  const principal = principalOf(access);
  if (principal !== undefined && principal.session !== null)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message:
        "A session's token makes no lasting change to the account or its tokens",
    });
}

/**
 * A full credential: a signed-in person, or a full-access token. A fine-grained token is narrower
 * than whatever it would make, so it never makes, rotates, lists or revokes a credential or an agent,
 * changes an account's profile, caps or what it may start, or reports usage, for its own account or (with a site
 * administrator's) anyone else's. No permission a token can hold grants it. 403 otherwise.
 */
function requireFullCredential(access: Account.ContextAccess): void {
  const principal = principalOf(access);
  if (principal !== undefined && principal.token !== null)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message:
        "A fine-grained token can't manage an account: use a full-access token or sign in",
    });
}

/**
 * What a person alone does (make their personal token): the person themselves (lib's actsAsPerson),
 * signed in or on a full-access token of theirs, or in a browser such a token opened. 403
 * sign-in-required for a fine-grained token or an agent.
 */
function requirePerson(access: Account.ContextAccess, what: string): void {
  const principal = principalOf(access);
  if (principal === undefined || !actsAsPerson(principal))
    throw signInRequired(what);
}

/**
 * What a person does to their agents or computers takes the person themselves (actsAsPerson): 403
 * sign-in-required for a fine-grained token. An agent acting within its own
 * rights, and a service's own call, go on to the act's own checks, which never count an agent as
 * its person.
 */
function refuseNarrowPerson(access: Account.ContextAccess, what: string): void {
  const principal = principalOf(access);
  if (
    principal !== undefined &&
    principal.kind !== "agent" &&
    !actsAsPerson(principal)
  )
    throw signInRequired(what);
}

/**
 * The caller's fine-grained token for managing `orgId`'s agents (its "agents: write"), or undefined
 * for a full credential, whose own checks follow. Any other fine-grained token is 403: no other
 * permission manages an agent. A person's only: an agent never uses it, whatever its
 * seal says. That the person still owns the organization is the caller's to check, live.
 */
function agentsTokenOf(
  access: Account.ContextAccess,
  orgId: number,
): ClaimsToken | undefined {
  const principal = principalOf(access);
  if (principal === undefined || principal.token === null) return undefined;
  if (principal.kind !== "user" || principal.token.agentsOrg === null)
    requireFullCredential(access);
  if (principal.token.agentsOrg !== orgId)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "This token manages another organization's agents",
    });
  return principal.token;
}

/**
 * Self, its person owner, an owner of the organization that owns it (1), or a site administrator
 * (1): 403 otherwise.
 */
async function requireSelfOwnerOrAdmin(
  access: Account.ContextAccess,
): Promise<void> {
  if (isSelf(access) || isPersonOwner(access)) return;
  if (await isOrgOwner(access)) return;
  if (await letInAsAdmin(access)) return;
  throw FORBIDDEN();
}

/**
 * Who makes, widens or rotates this account's tokens: 403 otherwise. A person's, only the person; an
 * agent's, itself, its person owner or an owner of its organization. A token opens what its account may, so
 * administering the site gives nobody one, but a stand-in's first (givesStandIn). An administrator still ends them
 * (requireSelfOwnerOrAdmin).
 */
async function requireTokenMaker(access: Account.ContextAccess): Promise<void> {
  if (isSelf(access) || isPersonOwner(access)) return;
  if (await isOrgOwner(access)) return;
  throw new HttpError({
    status: 403,
    type: "forbidden",
    message:
      access.context.entity.type === "User"
        ? "A person's tokens are made only by that person"
        : "An agent's tokens are made only by its person, an owner of its organization or the agent itself",
  });
}

/** Whether the caller reads the whole profile: itself, its person owner or an administrator (1). */
async function readsWhole(access: Account.ContextAccess): Promise<boolean> {
  return isSelf(access) || isPersonOwner(access) || (await isSiteAdmin(access));
}

/**
 * The account to whoever readsWhole lets in, but where its person is: that's theirs alone, and an administrator has no
 * use for it.
 */
function wholeView(access: Account.ContextAccess): Account.Val {
  const { entity } = access.context;
  return isSelf(access) ? entity : { ...entity, zone: null };
}

/** The account as anyone may see it. */
function publicView(entity: Account.Val): Account.PublicView {
  return {
    accountId: entity.accountId,
    login: entity.login,
    type: entity.type,
    name: entity.name,
    bio: entity.bio,
    ownerId: entity.ownerId,
    createdAt: entity.createdAt,
    revokedAt: entity.revokedAt,
    retiredAt: entity.retiredAt,
    siteAdmin: entity.siteAdmin,
    placeholder: entity.placeholder,
  };
}

/**
 * A profile change: 422 on a field that isn't a string within its bound. Each is kept trimmed: a
 * space typed at either end isn't part of the name or the bio.
 */
function parseProfileChange(body: unknown): Account.ProfileChange {
  if (!isRecord(body)) throw invalid("Expected an object");
  const name =
    typeof body["name"] === "string" ? body["name"].trim() : body["name"];
  const bio =
    typeof body["bio"] === "string" ? body["bio"].trim() : body["bio"];
  if (
    name !== undefined &&
    (typeof name !== "string" || name.length > MAX_NAME)
  )
    throw invalid("name: a string of at most " + MAX_NAME);
  if (bio !== undefined && (typeof bio !== "string" || bio.length > MAX_BIO))
    throw invalid("bio: a string of at most " + MAX_BIO);
  return {
    ...(typeof name === "string" ? { name } : {}),
    ...(typeof bio === "string" ? { bio } : {}),
  };
}

/** A construction body: 422 on anything malformed, by kind. */
/** The budget an agent starts with: none, or an amount a fund would take. */
function parseStartingBudget(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= Budget.MAX_AMOUNT
  )
    return value;
  throw invalid("budget: micro-dollars, more than 0, or null");
}

/** Whose budget an agent's maker spends from; absent: a person made it. */
function parseBudgetId(value: unknown): number | undefined {
  if (value === undefined || isId(value)) return value;
  throw invalid("budgetId: the agent whose budget its maker spends from");
}

/** An agent's switch at construction (githost#530): true or false. */
function parseMayStart(value: unknown): boolean {
  if (typeof value !== "boolean")
    throw invalid("mayStart: whether it may start agents, true or false");
  return value;
}

/** An agent's creator and chain: the creator first in a chain of distinct ids, within the seal's cap. */
function parseLineage(
  creatorId: unknown,
  chain: unknown,
): { creatorId: number; chain: number[] } {
  if (!isId(creatorId)) throw invalid("creatorId: who made the agent, by id");
  const list: readonly unknown[] = Array.isArray(chain) ? chain : [];
  const ids = list.filter(isId);
  if (
    !Array.isArray(chain) ||
    ids.length !== list.length ||
    ids.length === 0 ||
    ids.length > MAX_CLAIMS_CHAIN ||
    ids[0] !== creatorId ||
    new Set(ids).size !== ids.length
  )
    throw invalid(
      "chain: its creator first, up to the root, at most " +
        MAX_CLAIMS_CHAIN +
        " distinct ids",
    );
  return { creatorId, chain: ids };
}

function parseCreateBody(body: unknown): Account.CreateBody {
  if (!isRecord(body)) throw invalid("Expected an object");
  const { accountId, login, type, name, ownerId, firstOwner, given, bio } =
    body;
  const { creatorId, chain } = body;
  if (!isId(accountId)) throw invalid("accountId: a positive integer");
  // The directory claimed the login first (its rules); this is the shape check a forged body meets.
  // The acceptance agents' holder takes its reserved login, which no one else may.
  if (
    typeof login !== "string" ||
    !(
      validAccountLogin(login) ||
      validAcceptanceLogin(login) ||
      login.toLowerCase() === ACCEPTANCE_AGENTS
    )
  )
    throw invalid("login");
  if (typeof name !== "string" || name.length > MAX_NAME)
    throw invalid("name: a string of at most " + MAX_NAME);
  if (bio !== undefined && (typeof bio !== "string" || bio.length > MAX_BIO))
    throw invalid("bio: a string of at most " + MAX_BIO);
  if (bio !== undefined && type === "Bot") throw invalid("bio: not an agent's");
  switch (type) {
    case "User":
      if (ownerId !== undefined || firstOwner !== undefined)
        throw invalid("a person has no owner");
      if (given !== undefined || creatorId !== undefined || chain !== undefined)
        throw invalid("given, creatorId, chain: agents only");
      if (body["madeBy"] !== undefined && !isId(body["madeBy"]))
        throw invalid("madeBy: the administrator who made it, by id");
      if (
        body["standIn"] !== undefined &&
        (typeof body["standIn"] !== "boolean" || body["madeBy"] === undefined)
      )
        throw invalid("standIn: true or false, an administrator's to say");
      return {
        accountId,
        login,
        type,
        name,
        bio,
        madeBy: body["madeBy"],
        standIn: body["standIn"],
      };
    case "Organization":
      // No owner: the acceptance org (directory id 1), or a site administrator's (auth checked).
      if (!(isId(firstOwner) || firstOwner === null))
        throw invalid("firstOwner: the person creating the organization");
      if (ownerId !== undefined) throw invalid("ownerId: agents only");
      if (given !== undefined || creatorId !== undefined || chain !== undefined)
        throw invalid("given, creatorId, chain: agents only");
      return { accountId, login, type, name, bio, firstOwner };
    case "Bot":
      if (!isId(ownerId)) throw invalid("ownerId: an agent's owner, by id");
      if (firstOwner !== undefined)
        throw invalid("firstOwner: organizations only");
      const { models, effort } = AgentsOps.parseLimits(body);
      return {
        accountId,
        login,
        type,
        name,
        ownerId,
        given: AgentsOps.parseGiven(given),
        models: models ?? null,
        effort: effort ?? null,
        mayStart: parseMayStart(body["mayStart"]),
        ...parseLineage(creatorId, chain),
        budget: parseStartingBudget(body["budget"]),
        budgetId: parseBudgetId(body["budgetId"]),
        ...parsePlaceholder(body["placeholder"], given, body["budget"]),
      };
    default:
      throw invalid("type: User, Organization or Bot");
  }
}

/**
 * A placeholder's construction: its identity's time (never ahead of now) and who made it. It holds
 * nothing given and no budget, so even a body that skipped its owner's checks empowers nothing.
 */
function parsePlaceholder(
  value: unknown,
  given: unknown,
  budget: unknown,
): { placeholder?: Account.Placeholder } {
  if (value === undefined) return {};
  if (!isRecord(value)) throw invalid("placeholder: {createdAt, by}");
  const { createdAt, by } = value;
  if (!isId(createdAt) || createdAt > Date.now())
    throw invalid("placeholder.createdAt: a time, in milliseconds, not ahead");
  if (!isId(by)) throw invalid("placeholder.by: who makes it, by id");
  if (given !== null || (budget !== undefined && budget !== null))
    throw invalid("placeholder: given nothing, and no budget");
  return { placeholder: { createdAt, by } };
}

/** Is `error` a 409 `constructed`: the resource exists already, as a retried create leaves it. */
function isConstructed(error: unknown): boolean {
  // Read by shape: repo's client may throw its own copy of HttpError until it moves to lib's.
  return (
    typeof error === "object" &&
    error !== null &&
    Reflect.get(error, "status") === 409 &&
    Reflect.get(error, "type") === "constructed"
  );
}

/**
 * The account's resources in repo, made before its row: a
 * person's or an organization's Tenant (an agent's home is its owner's), then its Inbox. Each is
 * idempotent, so a create retried after a crash between them finishes the rest.
 */
async function constructExternal(
  context: Pick<Account.Context, "env">,
  body: Account.CreateBody,
  rid: string,
): Promise<void> {
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "construct",
    aud: ["repo"],
    acting: { for: body.accountId },
    rid,
  });
  if (body.type !== "Bot")
    try {
      await TenantClient.create(
        { TenantDomain: context.env.TenantDomain, token },
        {
          tenantId: body.accountId,
          kind: body.type,
          firstOwner: body.type === "Organization" ? body.firstOwner : null,
          // Nobody founded it: the built-in org (`acceptance`), or a site administrator's.
          ...(body.type === "Organization" && body.firstOwner === null
            ? { ownerless: true }
            : {}),
        },
      );
    } catch (error) {
      if (!isConstructed(error)) throw error;
    }
  try {
    await InboxClient.create(
      { InboxDomain: context.env.InboxDomain, token },
      { accountId: body.accountId },
    );
  } catch (error) {
    if (!isConstructed(error)) throw error;
  }
}

/** The account's row as its construction makes it. */
function newAccount(body: Account.CreateBody, now: number): Account.Val {
  const common = {
    accountId: body.accountId,
    login: body.login,
    name: body.name,
    siteAdmin: false,
    bio: body.type === "Bot" ? "" : (body.bio ?? ""),
    createdAt: now,
    revokedAt: null,
    retiredAt: null,
    placeholder: false,
    standIn: body.type === "User" && body.standIn === true,
    zone: null,
  };
  // A placeholder shows its identity's time, and is retired from the moment it's made.
  if (body.type === "Bot" && body.placeholder !== undefined)
    return {
      ...common,
      createdAt: body.placeholder.createdAt,
      retiredAt: now,
      placeholder: true,
      type: "Bot",
      ownerId: body.ownerId,
    };
  return body.type === "Bot"
    ? { ...common, type: "Bot", ownerId: body.ownerId }
    : { ...common, type: body.type, ownerId: null };
}

/**
 * Refuses a bio that holds a key it didn't hold before: anybody at all can read one. `by` is who writes it, for the
 * holder of a githost token in it.
 */
async function requireNoKey(
  env: Env,
  bio: { readonly now: string | undefined; readonly was?: string | undefined },
  by: KeysWritten.Write["by"],
): Promise<void> {
  const keys = KeysWritten.keysNewIn([{ where: "its text", ...bio }]);
  if (keys !== undefined)
    throw await KeysWritten.refusalOf(
      env.CredentialLeakedQueue,
      { what: "this bio", place: "a bio", by },
      keys,
    );
}

/** Change the account's own profile. */
function setProfile(
  context: Account.Context,
  change: Account.ProfileChange,
): Account.Val {
  const before = context.entity;
  context.entity = AccountSql.update(context.sql, {
    accountId: before.accountId,
    ...(change.name === undefined ? {} : { name: change.name }),
    ...(change.bio === undefined ? {} : { bio: change.bio }),
  });
  // The name is what the Tenant shows; it hears a change in the same stretch.
  if (context.entity.name !== before.name)
    StreamOps.record(
      context,
      {
        type: "account/profile",
        accountId: before.accountId,
        name: context.entity.name,
      },
      Date.now(),
    );
  return context.entity;
}

/**
 * PUT /zone {zone}: the time zone a person's browser is in, as a page they opened found it. The person alone, as
 * for their profile. The zone they're in already writes nothing.
 */
function setZone(access: Account.ContextAccess, body: unknown): void {
  requireNotSession(access);
  requireFullCredential(access);
  requireSelf(access);
  const { context } = access;
  const { accountId, type, zone } = context.entity;
  if (type !== "User") throw FORBIDDEN_SELF();
  const said =
    typeof body === "object" && body !== null && "zone" in body
      ? body.zone
      : undefined;
  if (typeof said !== "string" || knownZone(said) === undefined)
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "zone is a time zone's IANA name, such as Asia/Kathmandu",
    });
  // As the browser says it, never this runtime's name for it: the page compares the two.
  if (said !== zone)
    context.entity = AccountSql.update(context.sql, { accountId, zone: said });
}

/**
 * May the caller change this profile, a person's or an organization's? The account itself, on a full
 * credential and never a session's token; or, for an
 * organization, one of its owners (its Tenant says, 1), whose description (bio) and name it is.
 */
async function requireProfileEditor(
  access: Account.ContextAccess,
): Promise<void> {
  requireNotSession(access);
  requireFullCredential(access);
  if (isSelf(access)) return;
  const { context } = access;
  const { entity } = context;
  const principal = principalOf(access);
  if (
    entity.type === "Organization" &&
    principal !== undefined &&
    principal.kind === "user"
  ) {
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
    if (which.owners.includes(principal.id)) return;
  }
  // An organization's profile is its owners' to change, and the refusal says so (GitHub's: an owner).
  if (entity.type === "Organization")
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "Only an owner of the organization can change it",
    });
  throw FORBIDDEN_SELF();
}

/**
 * End this account: revoked or retired, with its personal tokens and web sessions, every connection
 * it gave an OAuth client and the tokens those issued, in one transaction. verify and the token
 * endpoint already refuse an ended account at read time; this makes the end durable, so nothing that
 * later reopens the account (a restore) brings a credential back with it. The tree's POST /revoke
 * and /retire come through here.
 */
function endAccount(
  context: Account.Context,
  end: { readonly revokedAt: number } | { readonly retiredAt: number },
  now: number,
  actor: Audit.Actor,
): Account.Val {
  return AuditActs.act(context, { actor, now }, () =>
    endAccountIn(context, end, now),
  );
}

/**
 * endAccount's writes, in the caller's transaction (one that also queues what the end owes), which
 * runs an audit act: the account's and its tokens' entries need one.
 */
function endAccountIn(
  context: Account.Context,
  end: { readonly revokedAt: number } | { readonly retiredAt: number },
  now: number,
): Account.Val {
  CredentialSql.revokeAll(context.sql, context.entity.accountId, now);
  ConnectorSql.revokeAll(context.sql, now);
  // The computers its tokens added end with them (githost#549).
  TokenRunnersOps.queueRunnersEnd(context, null, now);
  context.entity = recordEnd(
    context,
    AccountSql.update(context.sql, {
      accountId: context.entity.accountId,
      ...end,
      // Where they were is nothing the account needs once they're gone.
      ...("retiredAt" in end ? { zone: null } : {}),
    }),
  );
  return context.entity;
}

/**
 * The audit log's entry for an account revoked, retired or restored, under the act in force (which
 * the change fails without): when it ended, before and after. What becomes `context.entity`.
 */
function recordEnd(context: Account.Context, next: Account.Val): Account.Val {
  const was = context.entity;
  const ends = (v: Account.Val) => ({
    revokedAt: v.revokedAt,
    retiredAt: v.retiredAt,
  });
  // An agent's end is an "agent" entry on it, with the rest of its life; a person's is the account's.
  const id = was.accountId;
  const agent = was.type === "Bot";
  AuditSql.entry(context.sql, {
    what: agent ? "agent" : "account",
    who: { kind: "account", id },
    on: { kind: agent ? "agent" : "account", id },
    before: ends(was),
    after: ends(next),
  });
  return next;
}

/** PUT /site-admin's body. */
function parseSiteAdminBody(body: unknown): Account.SiteAdmin {
  const siteAdmin = isRecord(body) ? body["siteAdmin"] : undefined;
  if (typeof siteAdmin !== "boolean") throw invalid("siteAdmin: true or false");
  return { siteAdmin };
}

/** Is the caller auth's first-administrator claim, for this account? */
function isClaim(access: Account.ContextAccess): boolean {
  const { caller, context } = access;
  if (caller.kind !== "claims" || caller.opened.iss !== "auth") return false;
  const { claims } = caller.opened;
  return (
    claims.kind === "service" &&
    claims.purpose === "claim" &&
    claims.acting.kind === "for" &&
    claims.acting.id === context.entity.accountId
  );
}

/**
 * Make or unmake this person a site administrator: auth's first-administrator claim, or an
 * administrator as themselves (isSiteAdmin: signed in, or on their full-access token), read from their own Account
 * (1 subrequest). The row first, then signin's list of administrators (1), then the
 * directory's display copy (1), which every Users list shows: a repeat brings both in line if it
 * stopped between them.
 */
async function putSiteAdmin(
  access: Account.ContextAccess,
  body: Account.SiteAdmin,
  now: number,
): Promise<Account.Val> {
  const { context } = access;
  const claimed = isClaim(access);
  if (!claimed) {
    const principal = principalOf(access);
    if (principal === undefined) throw FORBIDDEN();
    if (!actsAsPerson(principal))
      throw signInRequired(
        "A site administrator is made or unmade by another administrator themselves.",
      );
    if (!(await letInAsAdmin(access))) throw FORBIDDEN();
  }
  if (context.entity.type !== "User")
    throw invalid("Only a person can be a site administrator");
  if (body.siteAdmin && context.entity.standIn)
    throw invalid("A stand-in can't be a site administrator");
  // After the await: the row is read again by its update.
  context.entity = AuditActs.act(
    context,
    claimed
      ? {
          actor: Audit.NOBODY,
          now,
          from: { act: null, why: "instance-claimed" },
        }
      : { actor: AuditActs.actorOf(access), now },
    () =>
      AccountSql.update(context.sql, {
        accountId: context.entity.accountId,
        siteAdmin: body.siteAdmin,
      }),
  );
  const { accountId } = context.entity;
  await SignInD1.write(SignInD1.writer(context.signin), [
    body.siteAdmin
      ? SignInD1.upsertAdminQuery(accountId, now)
      : SignInD1.deleteAdminQuery(accountId),
  ]);
  await setSiteAdmin(
    {
      reads: context.directory,
      expected: DIRECTORY_MIGRATIONS,
    },
    accountId,
    body.siteAdmin,
  );
  return context.entity;
}

export {
  isConstructed,
  recordEnd,
  isChainMember,
  requireFullCredential,
  requireNotSession,
  constructExternal,
  endAccount,
  endAccountIn,
  isOrgOwner,
  askOnce,
  orgStandingOf,
  orgStandingsOf,
  isPersonOwner,
  isId,
  isRecord,
  isSelf,
  isSiteAdmin,
  letInAsAdmin,
  json,
  newAccount,
  parseCreateBody,
  parseProfileChange,
  principalOf,
  publicView,
  readJson,
  readsWhole,
  wholeView,
  requireProfileEditor,
  requireSelf,
  refuseNarrowPerson,
  requirePerson,
  agentsTokenOf,
  requireSelfOwnerOrAdmin,
  requireTokenMaker,
  adminAccess,
  parseStandInToken,
  recordStandInToken,
  givesStandIn,
  standingBehind,
  requireNoKey,
  setProfile,
  setZone,
  parseSiteAdminBody,
  putSiteAdmin,
};
