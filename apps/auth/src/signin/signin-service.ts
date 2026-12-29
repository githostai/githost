// The signin aspect's typed service routes (backend-service), under /service/signin: what the
// sign-in page shows, the administrators' settings, invitations, and a person's linked identities.
// The fronts call them with a service claim for the person (`for` them, or `on` their seal:
// route-guard's personActedFor); an administrator's route
// asks that person's own Account whether they're one (the seal never says), then reads or writes D1.
import * as BillingStripe from "../billing/billing-stripe.ts";
import * as Claude from "../claude/claude.ts";
import * as PlanConfig from "@githost/lib/plan-config";
import { Conflict, Refused, query, type Reads } from "@githost/directory/d1";
import { isUpgrading } from "../error-response.ts";
import { accountByLogin, type DirectoryAccount } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as AccountClient from "../account/account-client.ts";
import * as Audit from "@githost/lib/audit";
import * as AccountOps from "../account/account-ops.ts";
import type { Env } from "../cloudflare.ts";
import {
  personActedFor,
  requirePersonFor,
  type Caller,
} from "../route-guard.ts";
import type * as Lineage from "../lineage/lineage.ts";
import type * as Service from "../service/service.ts";
import * as ReleaseOps from "../release/release-ops.ts";
import { signService } from "../sign.ts";
import { randomToken, sha256b64url } from "./seal.ts";
import * as SignInActs from "./signin-acts.ts";
import { deliverChangesOf } from "./signin-changes.ts";
import * as SignInD1 from "./signin-d1.ts";
import {
  browserOf,
  leakedOf,
  linkLine,
  sealLine,
  tokenOf,
} from "./signin-line.ts";
import * as SignInOps from "./signin-ops.ts";
import * as Providers from "./providers.ts";

/**
 * What a sign-in service route is handed: the Worker's env, the caller, the request's id, and the
 * request's one Reads of each database, made where it starts (service.ts).
 */
interface SignInAccess {
  readonly env: Env;
  readonly caller: Caller;
  readonly rid: string;
  /** Why a site administrator asks, in their words, where they said. */
  readonly reason: string | undefined;
  readonly directory: Reads;
  readonly signin: Reads;
}

/** The providers on, with the names their buttons say. */
function providerList(env: Env): Service.SignInInfo["providers"] {
  return Providers.resolveAll(env).map((p) => ({
    id: p.provider,
    name: p.name,
  }));
}

/** The providers on, with the issuer each trusts: an identity is a way in only at its issuer. */
function enabledIssuers(
  env: Env,
): { readonly provider: Service.Provider; readonly issuer: string }[] {
  return Providers.resolveAll(env).map((p) => ({
    provider: p.provider,
    issuer: Providers.issuerOf(p),
  }));
}

/** The person a service claim acts for: 403 when it names none. */
function forOf(caller: Caller): number {
  const id = personActedFor(caller);
  if (id === undefined)
    throw new HttpError({ status: 403, message: "Forbidden" });
  return id;
}

/** Who the request's seal says acts, for the audit log. */
const actorOf = ({ caller }: SignInAccess): Audit.Actor =>
  caller.kind === "claims" ? Audit.actorOf(caller.opened) : Audit.NOBODY;

/** A site administrator's act, for the audit log: the person their claim acts for. */
const adminAct = (
  access: SignInAccess,
  now: number,
  why: Audit.Why | null = null,
): SignInActs.SignInAct =>
  SignInActs.byAdmin(actorOf(access), now, why, access.reason);

/** The person the claim acts for, when they're a site administrator; 403 otherwise (1 subrequest). */
async function requireSiteAdmin(access: SignInAccess): Promise<number> {
  const accountId = forOf(access.caller);
  const token = await signService({
    keys: access.env.SERVICE_KEYS,
    purpose: "site-admin",
    aud: ["auth"],
    acting: { for: accountId },
    rid: access.rid,
  });
  const answer = await AccountClient.getSiteAdmin(
    { AccountDomain: access.env.AccountDomain, token },
    { accountId },
  ).catch((error: unknown) => {
    if (error instanceof HttpError && error.status === 404)
      return { siteAdmin: false };
    throw error;
  });
  if (!answer.siteAdmin)
    throw new HttpError({
      status: 403,
      message: "Must be a site administrator",
    });
  return accountId;
}

/**
 * GET /service/site-admin: 204 when the account the claim acts for is a site administrator, 403
 * otherwise. For a front about to send another Worker an administrator's request (api's
 * /api/admin routes that repo serves): the seal says who, and only auth says what they may do.
 */
async function getSiteAdmin(access: SignInAccess): Promise<Response> {
  await requireSiteAdmin(access);
  return new Response(null, { status: 204 });
}

/** GET /service/signin/info: what the sign-in page shows, to anyone. */
async function getInfo(access: SignInAccess): Promise<Response> {
  // Both from the same rows, so the newest githost-runner costs this no read.
  const rows = await query(access.signin, SignInD1.settingsQuery());
  const settings = SignInOps.settingsFrom(rows);
  const runner = ReleaseOps.newestRunner(rows);
  const info: Service.SignInInfo = {
    name: settings.name,
    join: settings.join,
    providers: providerList(access.env),
    claimOpen: settings.claimed === null,
    plans: PlanConfig.publicPlans(access.env),
    billing: BillingStripe.stripeConfig(access.env) !== undefined,
    machines: Claude.containersOn(access.env.AGENT_CONTAINERS),
    runner:
      runner === undefined
        ? null
        : {
            version: runner.version,
            mends: runner.mends ?? null,
            needed: runner.needed ?? null,
          },
  };
  return AccountOps.json(info);
}

/** GET /service/signin/settings: the policy, the name, the invitations and the claim. */
async function getSettings(access: SignInAccess): Promise<Response> {
  await requireSiteAdmin(access);
  const { settings, invites } = await SignInOps.readSettingsAndInvites(
    access.signin,
  );
  const answer: Service.SignInSettings = {
    join: settings.join,
    domains: settings.domains,
    verifiedEmail: settings.verifiedEmail,
    name: settings.name,
    claimed: settings.claimed,
    invites,
    providers: providerList(access.env),
  };
  return AccountOps.json(answer);
}

/** PUT /service/signin/settings: set the join policy. */
async function putSettings(
  access: SignInAccess,
  request: Request,
): Promise<Response> {
  await requireSiteAdmin(access);
  const change = SignInOps.parsePolicy(await AccountOps.readJson(request));
  return AccountOps.json(await SignInOps.setPolicy(access.signin, change));
}

/** PUT /service/signin/instance: name the instance. */
async function putInstance(
  access: SignInAccess,
  request: Request,
): Promise<Response> {
  await requireSiteAdmin(access);
  const body = SignInOps.parseInstanceName(await AccountOps.readJson(request));
  await SignInOps.setInstanceName(access.signin, body.name);
  return AccountOps.json(body);
}

/** POST /service/signin/invites: invite someone by email. */
async function postInvite(
  access: SignInAccess,
  request: Request,
): Promise<Response> {
  const admin = await requireSiteAdmin(access);
  const body = SignInOps.parseInviteBody(await AccountOps.readJson(request));
  return AccountOps.json(
    await SignInOps.invite(access.signin, body, admin, Date.now()),
    201,
  );
}

/** DELETE /service/signin/invites/:email: withdraw an unused invitation. */
async function deleteInvite(
  access: SignInAccess,
  email: string,
): Promise<Response> {
  await requireSiteAdmin(access);
  const normalized = SignInOps.normalizeEmail(email);
  if (normalized === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "No such invitation",
    });
  await SignInOps.withdrawInvite(access.signin, normalized);
  return new Response(null, { status: 204 });
}

/** A person who can sign in, by login (1 subrequest): 404 for an agent, an org or nobody. */
async function personByLogin(
  access: SignInAccess,
  login: string,
): Promise<DirectoryAccount> {
  const account = await accountByLogin(access.directory, login);
  if (
    account === undefined ||
    account.type !== "User" ||
    account.revoked ||
    account.retiredAt !== undefined
  )
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "No person signs in here as " + login,
    });
  return account;
}

/**
 * POST /service/signin/links: a one-time sign-in link for an existing person, replacing any they
 * had. The code is the link's only secret: in the URL answered once, kept only as its hash. Whoever
 * opens it is that person from then on, so it takes the administrator themselves (actsAsPerson):
 * signed in, or on their full-access token, which is them.
 */
async function postLink(
  access: SignInAccess,
  request: Request,
): Promise<Response> {
  requirePersonFor(
    access.caller,
    "A sign-in link is made by a site administrator themselves.",
  );
  const admin = await requireSiteAdmin(access);
  const body = SignInOps.parseLinkBody(await AccountOps.readJson(request));
  const person = await personByLogin(access, body.login);
  const on = callerOn(access);
  const madeWith =
    on === null ? null : await linkLine(access, admin, on, person.id);
  const code = randomToken();
  const now = Date.now();
  // As of when their seal was signed, up to a minute ago: one from before they signed out everywhere may
  // arrive after it, and the link it makes must count as made before (credential-ops.ts linkStands).
  const { caller } = access;
  const madeAt =
    caller.kind === "claims" ? Math.min(now, caller.opened.signedAt) : now;
  const link = await SignInOps.issueLink(
    access.signin,
    {
      hash: await sha256b64url(code),
      account_id: person.id,
      created_by: admin,
      created_at: madeAt,
      expires_at: now + body.hours * 3_600_000,
      made_with: SignInD1.lineText(madeWith),
    },
    adminAct(access, now),
  );
  const answer: Service.SignInLink = {
    login: person.login,
    url:
      access.env.PUBLIC_ORIGIN.replace(/\/+$/, "") +
      "/signin/link?code=" +
      code,
    expiresAt: new Date(link.expires_at).toISOString(),
  };
  return AccountOps.json(answer, 201);
}

/** DELETE /service/signin/links/:login: revoke a person's sign-in link. */
async function deleteLink(
  access: SignInAccess,
  login: string,
): Promise<Response> {
  await requireSiteAdmin(access);
  const person = await personByLogin(access, login);
  if (
    !(await SignInOps.revokeLink(
      access.signin,
      person.id,
      adminAct(access, Date.now()),
    ))
  )
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "No sign-in link for " + person.login,
    });
  return new Response(null, { status: 204 });
}

/** A person's ways in, each with how it stands; with `about`, that one's alone is sure (standingsOf). */
const standings = async (
  access: SignInAccess,
  accountId: number,
  about?: { readonly provider: string; readonly subject: string },
): Promise<readonly SignInOps.Standing[]> =>
  await SignInOps.standingsOf(
    access.signin,
    accountId,
    enabledIssuers(access.env),
    async (line) => await leakedOf(access, line),
    about,
  );

/** What the caller is acting on: null for a browser from before it said, with no token. */
function callerOn(access: SignInAccess): Lineage.Source | null {
  const { caller } = access;
  const on = {
    madeWithId: tokenOf(actorOf(access)),
    webSession:
      caller.kind === "claims" ? browserOf(caller.opened.claims) : null,
  };
  return on.madeWithId === null && on.webSession === null ? null : on;
}

/**
 * POST /service/signin/identities/:provider/:subject/keep: the person says a paused way in is theirs, by themselves
 * (actsAsPerson). Only one that's paused, so there's always a way in that isn't in question; and never from a
 * browser or token that came from something leaked, which is who it's paused for.
 */
async function postKeep(
  access: SignInAccess,
  provider: string,
  subject: string,
): Promise<Response> {
  const accountId = requirePersonFor(
    access.caller,
    "Keeping a sign-in method takes you.",
  );
  const mine = await standings(access, accountId, { provider, subject });
  const it = mine.find((i) => i.provider === provider && i.subject === subject);
  if (it === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "No such linked identity",
    });
  if (it.standing !== "paused")
    throw new HttpError({
      status: 409,
      type: "not-paused",
      message:
        it.standing === "good"
          ? "This way to sign in isn't paused"
          : "Link another way to sign in first",
    });
  const on = callerOn(access);
  const line = on === null ? null : await sealLine(access, accountId, on);
  if (line !== null && (await leakedOf(access, line)).size > 0)
    throw new HttpError({
      status: 403,
      type: "came-from-leaked",
      message: "Sign in another way to keep this one",
    });
  const now = Date.now();
  await orChanged(
    SignInOps.keep(
      access.signin,
      it,
      mine.length,
      line,
      tokenOf(actorOf(access)),
      now,
    ),
  );
  await deliverChangesOf(access.env, access.signin, accountId, now);
  return new Response(null, { status: 204 });
}

/** 409 where the person's ways in changed between a write and what it was decided from. */
async function orChanged(write: Promise<void>): Promise<void> {
  try {
    await write;
  } catch (error) {
    if (isUpgrading(error)) throw error;
    if (error instanceof Refused || error instanceof Conflict)
      throw new HttpError({
        status: 409,
        type: "changed",
        message: "Your identities changed meanwhile: try again",
      });
    throw error;
  }
}

/** GET /service/signin/identities: the person's linked identities. */
async function getIdentities(access: SignInAccess): Promise<Response> {
  const accountId = forOf(access.caller);
  const answer: Service.IdentityList = {
    identities: (await standings(access, accountId)).map(
      SignInOps.identityView,
    ),
  };
  return AccountOps.json(answer);
}

/** GET /service/signin/accounts/:login/identities: a person's, for an administrator. */
async function getIdentitiesOf(
  access: SignInAccess,
  login: string,
): Promise<Response> {
  await requireSiteAdmin(access);
  const person = await personByLogin(access, login);
  const answer: Service.IdentityList = {
    identities: (await standings(access, person.id)).map(
      SignInOps.identityView,
    ),
  };
  return AccountOps.json(answer);
}

/**
 * DELETE /service/signin/identities/:provider/:subject: unlink one, never the last way in, by the
 * person themselves (actsAsPerson): signed in, or on their full-access token. Their Account hears at
 * once, and signs out the browsers signed in with it (audit/audit-sign-ins.ts).
 */
async function deleteIdentity(
  access: SignInAccess,
  provider: string,
  subject: string,
): Promise<Response> {
  const accountId = requirePersonFor(
    access.caller,
    "Unlinking a sign-in method takes you.",
  );
  const now = Date.now();
  await orChanged(
    SignInOps.unlink(
      access.signin,
      accountId,
      { provider, subject },
      enabledIssuers(access.env),
      tokenOf(actorOf(access)),
      now,
    ),
  );
  await deliverChangesOf(access.env, access.signin, accountId, now);
  return new Response(null, { status: 204 });
}

export type { SignInAccess };
export {
  postKeep,
  deleteIdentity,
  deleteInvite,
  deleteLink,
  getSiteAdmin,
  postLink,
  enabledIssuers,
  getIdentities,
  getIdentitiesOf,
  getInfo,
  getSettings,
  postInvite,
  putInstance,
  putSettings,
  requireSiteAdmin,
};
