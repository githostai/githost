// Making people, organizations and agents over REST:
// - `POST /api/v3/admin/users {login, name?}` and `POST /api/v3/admin/organizations {login,
//   profile_name?, admin?}`: GitHub Enterprise's site-administrator routes, onto auth's
//   POST /service/accounts with S(api, create) on the caller's seal. auth decides: a person only
//   for a site administrator, an organization for any person, who becomes its first owner.
// - `POST /api/v3/user/agents` and `POST /api/v3/orgs/:org/agents {name, repositories?, role?, …}`:
//   an owned agent, made by its owner's Account object on the caller's seal, its token answered once. An
//   agent makes its own through the first, for its own owner. GitHub has no agents; these are ours.
// - `DELETE /api/v3/admin/users/:username`: GitHub Enterprise's path, for an account nobody ever used,
//   at its Account object on the caller's seal.
// - `POST /api/v3/admin/users/:username/authorizations {scopes?, note?}`: GitHub Enterprise's path,
//   for yourself, with your own web session's or full-access token's text as the bearer (an operator's
//   script): your full-access token, made at your Account object, which checks the bearer. Or, as a site
//   administrator, for a stand-in (githost#747), on your seal; `DELETE` ends every one it has. Anyone else's is
//   refused 403. Classic scopes have no equivalent: it reaches what the person does. Its text is answered once.
// - `POST /api/v3/agents/:owner/:name/revoke` and `/restore`: at the agent's Account object, on the
//   caller's seal; a restore answers a new token, once.
// - `GET` and `PUT /api/v3/agents/:owner/:name/may_start`: whether the agent starts agents, and on what, read
//   and set there too. `POST /api/v3/agents/:owner/:name/repositories`: a role on repositories, given to it. `GET` and
//   `DELETE …/repositories/all`: its role on every one, and who below loses what with it, read and taken away (#906).
//
// Subrequests: the caller (CALLER_CALLS), then at most 5 (routes.ts has each).
import {
  createAgent,
  createAgentWithoutToken,
  getStarts,
  makePlaceholder,
  giveRepositories,
  replaceAgentTokens,
  reassignAgent,
  resolveAgent,
  restoreAgent,
  retireAgent,
  revokeAccount,
  setCreator,
  setStarts,
} from "@githost/auth/agents-client";
import type * as Agents from "@githost/auth/agents";
import type * as Credential from "@githost/auth/credential";
import { NONE } from "@githost/auth/budget";
import { getAccount } from "@githost/auth/account-client";
import {
  createFullToken,
  createToken,
  endCredentials,
} from "@githost/auth/credential-client";
import { removeAccount } from "@githost/auth/removal-client";
import { registerAccount } from "@githost/auth/service-client";
import {
  accountByLogin,
  agentsByLogins,
  namedByIds,
  reposByIds,
} from "@githost/directory/read";
import * as TenantClient from "@githost/repo/tenant";
import { simpleUser } from "@githost/github-shapes/users";
import type { Given } from "@githost/lib/agent-roles";
import { HttpError } from "@githost/lib/http-error";
import {
  GIVING_FIELDS,
  parseGiving,
  parseStarts,
  requireKnown,
  startsOut,
  withGiven,
} from "@githost/rest/limits";
import { bearerOf } from "../caller/caller.ts";
import { reasonOfBody } from "../admin/admin-ops.ts";
import { serviceClaim } from "../claims/service-claims.ts";
import { readableBy } from "./limits.ts";
import { budgetOut } from "./sessions-ops.ts";
import { json } from "./rest-http.ts";
import {
  READ_METER,
  WRITE_METER,
  bodyOf,
  callerOf,
  originOf,
  type RestCall,
  type RestCaller,
} from "./rest-ops.ts";

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "validation", message });

const forbidden = (message: string): HttpError =>
  new HttpError({ status: 403, type: "forbidden", message });

const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

/** The caller, who must have a credential: 401 for a stranger. */
async function signedIn(
  call: RestCall,
  meter = WRITE_METER,
): Promise<RestCaller & { readonly seal: string }> {
  const caller = await callerOf(call, meter);
  if (caller.seal === undefined)
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "Requires authentication",
    });
  return { ...caller, seal: caller.seal };
}

/** A string field, or undefined when absent; 422 for any other type. */
function optionalText(
  body: Record<string, unknown>,
  key: string,
): string | undefined {
  const v = body[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") throw invalid(key + " must be a string");
  return v;
}

function requiredText(body: Record<string, unknown>, key: string): string {
  const v = optionalText(body, key);
  if (v === undefined || v === "") throw invalid(key + " is required");
  return v;
}

/** auth's service scope with S(api, create) on the caller's seal. */
async function createAccess(
  call: RestCall,
  caller: RestCaller & { readonly seal: string },
) {
  return {
    AuthService: call.env.AuthService,
    token: await serviceClaim(
      call.env.SERVICE_KEYS,
      {
        callee: "auth",
        purpose: "create",
        acting: { kind: "on", seal: caller.seal },
        rid: caller.rid,
      },
      caller.now,
    ),
  };
}

/** @route POST /api/v3/admin/users */
async function postAdminUser(call: RestCall): Promise<Response> {
  const body = await bodyOf(call.request);
  const login = requiredText(body, "login");
  const name = optionalText(body, "name") ?? "";
  const caller = await signedIn(call);
  const made = await registerAccount(await createAccess(call, caller), {
    login,
    type: "User",
    name,
  });
  return json(
    simpleUser(originOf(call.env, call.url), {
      id: made.accountId,
      login: made.login,
      type: "User",
    }),
    201,
  );
}

/**
 * @route DELETE /api/v3/admin/users/:username
 *
 * A login nobody has and a caller who isn't a site administrator get the one 404: the Account decides.
 */
async function deleteAdminUser(
  call: RestCall,
  username: string,
): Promise<Response> {
  const caller = await signedIn(call);
  const account = await accountByLogin(call.directory, username);
  if (
    account === undefined ||
    account.login.toLowerCase() !== username.toLowerCase()
  )
    throw notFound();
  const { removed } = await removeAccount(
    { AccountDomain: call.env.AccountDomain, token: caller.seal },
    { accountId: account.id },
  );
  return removed
    ? new Response(null, { status: 204 })
    : json({ message: "The account is being removed" }, 202);
}

/** @route POST /api/v3/admin/users/:username/authorizations */
async function postImpersonationToken(
  call: RestCall,
  username: string,
): Promise<Response> {
  const body = await bodyOf(call.request);
  const note = optionalText(body, "note") ?? "impersonation";
  const scopes = body["scopes"];
  if (
    scopes !== undefined &&
    !(Array.isArray(scopes) && scopes.every((s) => typeof s === "string"))
  )
    throw invalid("scopes must be a list of strings");
  const caller = await signedIn(call);
  const person = await accountByLogin(call.directory, username);
  if (person === undefined) throw notFound();
  if (person.type !== "User")
    throw invalid("only a person has a full-access token");
  const ref = { accountId: person.id };
  const expires = { kind: "default" } as const;
  const { AccountDomain } = call.env;
  // Their own, on the credential's own text, as it came: a seal can't say whether a session or a token made it,
  // so auth asks for the session itself and refuses everything else. Anyone else's is auth's to refuse, unless
  // they're a stand-in and the caller a site administrator (githost#747).
  const made =
    person.id === caller.principal?.id
      ? await createFullToken(
          {
            AccountDomain,
            token: bearerOf(call.request.headers.get("authorization")),
          },
          ref,
          { name: note, expires },
        )
      : await createToken({ AccountDomain, token: caller.seal }, ref, {
          name: note,
          full: true,
          permissions: {},
          repositories: "all",
          refs: null,
          paths: null,
          agentsOrg: null,
          expires,
        });
  const at = new Date(made.view.createdAt).toISOString();
  return json(
    {
      // GitHub numbers an authorization; auth names its tokens, so the id is the token's name.
      id: made.view.tokenId,
      token: made.token,
      token_last_eight: made.token.slice(-8),
      hashed_token: null,
      note,
      note_url: null,
      scopes: scopes ?? [],
      fingerprint: null,
      created_at: at,
      updated_at: at,
      expires_at:
        made.view.expiresAt === null
          ? null
          : new Date(made.view.expiresAt).toISOString(),
      user: simpleUser(originOf(call.env, call.url), {
        id: person.id,
        login: person.login,
        type: "User",
      }),
    },
    201,
  );
}

/**
 * @route DELETE /api/v3/admin/users/:username/authorizations
 *
 * A stand-in's only: ending an ordinary person's signs them out everywhere, which this path's name doesn't say.
 */
async function deleteImpersonationTokens(
  call: RestCall,
  username: string,
): Promise<Response> {
  const caller = await signedIn(call);
  const person = await accountByLogin(call.directory, username);
  if (person === undefined) throw notFound();
  const access = { AccountDomain: call.env.AccountDomain, token: caller.seal };
  const ref = { accountId: person.id };
  const account = await getAccount(access, ref);
  if (!("standIn" in account && account.standIn))
    throw forbidden("Only a stand-in's tokens are ended here");
  await endCredentials(access, ref);
  return new Response(null, { status: 204 });
}

/** @route POST /api/v3/admin/organizations */
async function postAdminOrganization(call: RestCall): Promise<Response> {
  const body = await bodyOf(call.request);
  const login = requiredText(body, "login");
  const name = optionalText(body, "profile_name") ?? "";
  const admin = optionalText(body, "admin");
  const caller = await signedIn(call);
  // auth makes the caller the first owner; naming anyone else would be a promise it can't keep.
  if (
    admin !== undefined &&
    admin.toLowerCase() !== (caller.principal?.login ?? "").toLowerCase()
  )
    throw invalid("admin must be you: the caller becomes the first owner");
  const made = await registerAccount(await createAccess(call, caller), {
    login,
    type: "Organization",
    name,
  });
  return json(
    simpleUser(originOf(call.env, call.url), {
      id: made.accountId,
      login: made.login,
      type: "Organization",
    }),
    201,
  );
}

/** An owned agent as these routes answer it, with its token when one was just made. */
function agentAnswer(
  call: RestCall,
  agent: { accountId: number; login: string; name: string; revoked: boolean },
  made: Credential.TokenCreated | null | undefined,
) {
  return {
    ...simpleUser(originOf(call.env, call.url), {
      id: agent.accountId,
      login: agent.login,
      type: "Bot",
    }),
    name: agent.name,
    revoked: agent.revoked,
    ...(made === undefined || made === null
      ? {}
      : {
          token: made.token,
          // When it ends: with the token that gave it, or never.
          token_expires_at:
            made.view.expiresAt === null
              ? null
              : new Date(made.view.expiresAt).toISOString(),
        }),
  };
}

const isNames = (v: unknown): v is readonly string[] =>
  Array.isArray(v) && v.every((n) => typeof n === "string");

/** What an agent's creation takes: anything else is refused, so nothing asked for is dropped. */
const AGENT_FIELDS: readonly string[] = [
  "name",
  "display_name",
  ...GIVING_FIELDS,
  "may_start",
  "secrets",
  "token",
];

/**
 * @route POST /api/v3/user/agents
 * @route POST /api/v3/orgs/:org/agents
 * `org` undefined: the caller's own, or, when an agent asks, its owner's: an agent's agents have
 * its owner, a person or an organization, and auth holds each to what its maker may do.
 */
async function postAgent(
  call: RestCall,
  org: string | undefined,
): Promise<Response> {
  const body = await bodyOf(call.request);
  requireKnown(body, AGENT_FIELDS, "");
  const name = requiredText(body, "name");
  const displayName = optionalText(body, "display_name") ?? null;
  const asked = parseGiving(body);
  // Whether it may make and start agents (githost#530): on unless said.
  const mayStart = body["may_start"] ?? true;
  if (typeof mayStart !== "boolean") throw invalid("may_start: true or false");
  // Which of its person's Codespaces secrets it's given (githost#159).
  const secrets = body["secrets"] ?? [];
  if (!isNames(secrets))
    throw invalid("secrets: names of your Codespaces secrets");
  // Made with a token, shown in this answer alone, unless said.
  const firstToken = body["token"] ?? true;
  if (typeof firstToken !== "boolean") throw invalid("token: true or false");
  const caller = await signedIn(call);
  const principal = caller.principal;
  let ownerId = principal?.id ?? 0;
  if (principal?.kind === "agent") {
    if (org !== undefined)
      throw forbidden("agents make agents through POST /api/v3/user/agents");
    if (principal.owner === null)
      throw forbidden("this agent has no owner to make agents for");
    ownerId = principal.owner;
  }
  if (org !== undefined) {
    const o = await accountByLogin(call.directory, org);
    if (o?.type !== "Organization") throw notFound();
    ownerId = o.id;
  }
  const make = async (given: Given | null) => {
    const at = { AccountDomain: call.env.AccountDomain, token: caller.seal };
    const owner = { accountId: ownerId };
    const { budget, models, effort } = asked;
    const making = {
      name,
      displayName,
      given,
      budget,
      models,
      effort,
      mayStart,
      secrets,
    };
    return firstToken
      ? await createAgent(at, owner, making)
      : {
          ...(await createAgentWithoutToken(at, owner, making)),
          token: undefined,
        };
  };
  const { role, repositories } = asked;
  const made =
    repositories === null
      ? await make(null)
      : await withGiven({ role, repositories }, readableBy(call, caller), make);
  const named = await namedByIds(call.directory, made.chain);
  // Named by its person and not given after all: the directory once more (1).
  const left =
    made.notGiven === "all"
      ? "all"
      : [...(await reposByIds(call.directory, made.notGiven)).values()].map(
          (repo) => repo.owner + "/" + repo.name,
        );
  const chain = made.chain.flatMap((id) => {
    const agent = named.agents.get(id);
    const login = agent?.login ?? named.accounts.get(id)?.login;
    if (login === undefined) return [];
    return [{ login, id, type: agent === undefined ? "User" : "Bot" }];
  });
  const creator = chain[0];
  return json(
    {
      ...agentAnswer(call, made.agent, made.token),
      // Named as the list names it: its display name, null without one (rest agentShape).
      name: displayName,
      creator:
        creator === undefined ? null : { login: creator.login, id: creator.id },
      chain,
      repositories,
      role: repositories === null ? null : role,
      may_start: mayStart,
      models: asked.models,
      max_effort: asked.effort,
      budget: budgetOut({ ...NONE, budget: asked.budget }),
      not_given: left,
    },
    201,
  );
}

/**
 * @route POST /api/v3/orgs/:org/agents/placeholders
 * `{name, created_at?}`: a placeholder agent `org/name` for an identity from before githost (an
 * import's author), made already retired, with no token, session, role or budget (auth decides who
 * may: an owner, or an org agent that may start agents). 201 made, 200 there already; 409 names a
 * real agent of that name, live or retired, to map to instead.
 */
async function postPlaceholder(call: RestCall, org: string): Promise<Response> {
  const body = await bodyOf(call.request);
  requireKnown(body, ["name", "created_at"], "");
  const name = requiredText(body, "name");
  const shown = optionalText(body, "created_at");
  const createdAt = shown === undefined ? null : Date.parse(shown);
  if (createdAt !== null && !Number.isFinite(createdAt))
    throw invalid("created_at: an ISO 8601 time");
  const caller = await signedIn(call);
  const o = await accountByLogin(call.directory, org);
  if (o?.type !== "Organization") throw notFound();
  const made = await makePlaceholder(
    { AccountDomain: call.env.AccountDomain, token: caller.seal },
    { accountId: o.id },
    { name, createdAt },
  );
  return json(
    {
      ...agentAnswer(call, made.agent, undefined),
      name: null,
      // githost's own: an identity from before githost, never one that acted here.
      placeholder: true,
      created: made.created,
    },
    made.created ? 201 : 200,
  );
}

/**
 * @route POST /api/v3/agents/:owner/:name/revoke
 * @route POST /api/v3/agents/:owner/:name/restore
 * @route POST /api/v3/agents/:owner/:name/token
 * `token`: one new token in place of every one the agent had, its children and roles kept.
 */
async function postAgentState(
  call: RestCall,
  owner: string,
  name: string,
  act: "revoke" | "restore" | "token",
): Promise<Response> {
  const caller = await signedIn(call);
  const o = await accountByLogin(call.directory, owner);
  if (o === undefined) throw notFound();
  const access = {
    AccountDomain: call.env.AccountDomain,
    token: caller.seal,
    // Why, where it's a site administrator who does it: the agent's owner is told.
    reason: reasonOfBody(await bodyOf(call.request)),
  };
  const key = await resolveAgent(access, { accountId: o.id }, name);
  const ref = { accountId: key.accountId };
  if (act === "revoke") {
    await revokeAccount(access, ref);
    return json(agentAnswer(call, { ...key, revoked: true }, undefined));
  }
  if (act === "token") {
    const replaced = await replaceAgentTokens(access, ref);
    return json(agentAnswer(call, replaced.agent, replaced.token), 201);
  }
  const restored = await restoreAgent(access, ref);
  return json(agentAnswer(call, { ...key, revoked: false }, restored.token));
}

/** An agent by its owner's login and its name (2): 404 for either that isn't there. */
async function agentNamed(
  call: RestCall,
  seal: string,
  owner: string,
  name: string,
): Promise<Agents.Key & { readonly ownerId: number }> {
  const o = await accountByLogin(call.directory, owner);
  if (o === undefined) throw notFound();
  const key = await resolveAgent(
    { AccountDomain: call.env.AccountDomain, token: seal },
    { accountId: o.id },
    name,
  );
  return { ...key, ownerId: o.id };
}

/**
 * @route GET /api/v3/agents/:owner/:name/may_start
 * Whether the agent may make and start agents, and on which models and effort. Which repositories it works in,
 * and as what, is each one's collaborators' to say.
 */
async function getAgentStarts(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const caller = await signedIn(call, READ_METER);
  const agent = await agentNamed(call, caller.seal, owner, name);
  const starts = await getStarts(
    { AccountDomain: call.env.AccountDomain, token: caller.seal },
    { accountId: agent.accountId },
  );
  return json({
    login: agent.login,
    id: agent.accountId,
    ...startsOut(starts),
  });
}

/**
 * @route PUT /api/v3/agents/:owner/:name/may_start
 * {may_start?, models?, max_effort?}: whether the agent may make and start agents (githost#530) and on what
 * (githost#236), for itself alone; what's left out stays. auth decides who may: its owner, an owner of its
 * organization, or an agent above it, which gives no more than it has.
 */
async function putAgentStarts(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const body = await bodyOf(call.request);
  requireKnown(body, ["may_start", "models", "max_effort"], "");
  const asked = parseStarts(body);
  const caller = await signedIn(call);
  const agent = await agentNamed(call, caller.seal, owner, name);
  const starts = await setStarts(
    { AccountDomain: call.env.AccountDomain, token: caller.seal },
    { accountId: agent.accountId },
    asked,
  );
  return json({
    login: agent.login,
    id: agent.accountId,
    ...startsOut(starts),
  });
}

/**
 * @route POST /api/v3/agents/:owner/:name/repositories
 * {repositories: ["owner/name"] or "all", role?}: one owner's repositories given to an agent that's made
 * (githost#648), each checked first, as naming them at making does. auth decides who may: its owner, or an owner
 * of its organization. Refusals name each repository as it was asked for.
 */
async function postAgentRepositories(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const body = await bodyOf(call.request);
  requireKnown(body, ["repositories", "role"], "");
  const { repositories, role } = parseGiving(body);
  if (repositories === null)
    throw invalid('repositories is required: "all", or a list of "owner/name"');
  const caller = await signedIn(call);
  const agent = await agentNamed(call, caller.seal, owner, name);
  let ids: readonly number[] = [];
  const { notGiven } = await withGiven(
    { role, repositories },
    readableBy(call, caller),
    async (given) => {
      if (given.repos !== "all") ids = given.repos;
      return await giveRepositories(
        { AccountDomain: call.env.AccountDomain, token: caller.seal },
        { accountId: agent.accountId },
        given,
      );
    },
  );
  return json({
    login: agent.login,
    id: agent.accountId,
    role,
    not_given:
      notGiven === "all" || repositories === "all"
        ? notGiven
        : notGiven.map((id) => repositories[ids.indexOf(id)] ?? String(id)),
  });
}

/**
 * @route GET /api/v3/agents/:owner/:name/repositories/all
 * The agent's role on every repository of its owner's, and what taking it away would take from the agents below it
 * (githost#906): a page of them, `?after=` from `next`. `role` is null, and nobody loses anything, where it has
 * none. For whoever may take it away, which its owner's Tenant decides.
 */
async function getAgentEverywhere(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const caller = await signedIn(call, READ_METER);
  const agent = await agentNamed(call, caller.seal, owner, name);
  const all = await TenantClient.getLosing(
    { TenantDomain: call.env.TenantDomain, token: caller.seal },
    { tenantId: agent.ownerId },
    agent.accountId,
    new URL(call.request.url).searchParams.get("after"),
  );
  return json({
    login: agent.login,
    id: agent.accountId,
    role: all.role,
    given_at: all.givenAt === null ? null : new Date(all.givenAt).toISOString(),
    loses: {
      agents: all.agents.map((a) => ({
        login: a.login,
        id: a.accountId,
        role: a.role,
        repositories: a.repositories,
      })),
      next: all.next,
      complete: all.known,
    },
  });
}

/**
 * @route DELETE /api/v3/agents/:owner/:name/repositories/all
 * Its role on every repository of its owner's taken away, and what that gave the agents below it (githost#906). It
 * keeps the roles it has on repositories one by one. 204, where it had none too.
 */
async function deleteAgentEverywhere(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const caller = await signedIn(call);
  const agent = await agentNamed(call, caller.seal, owner, name);
  await TenantClient.deleteAgentAll(
    { TenantDomain: call.env.TenantDomain, token: caller.seal },
    { tenantId: agent.ownerId },
    agent.accountId,
  );
  return new Response(null, { status: 204 });
}

/**
 * @route POST /api/v3/users/:agent/retire
 * End an agent for good (docs/api/accounts.md): the agent by owner/name, retired too (1), then auth's POST /retire at its Account, on the
 * caller's seal, which decides who may (its creator, its chain, its owner, an owner of the org that
 * owns it, an administrator), ends its tokens and session, and hands what it held up a page at a
 * time in its own saga. A repeat changes nothing there. 202.
 */
async function postRetire(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const body = await bodyOf(call.request);
  requireKnown(body, ["reason"], "");
  const reason = optionalText(body, "reason") ?? null;
  const caller = await signedIn(call);
  // Retired too: auth's retire answers a repeat as the first, changing nothing (docs/api/accounts.md).
  const login = owner + "/" + name;
  const agent = (
    await agentsByLogins(call.directory, [login], "retired-too")
  ).get(login.toLowerCase());
  if (agent === undefined) throw notFound();
  const access = { AccountDomain: call.env.AccountDomain, token: caller.seal };
  await retireAgent(access, { accountId: agent.id }, { reason });
  return json(
    {
      ...agentAnswer(
        call,
        {
          accountId: agent.id,
          login: agent.login,
          name: agent.name,
          revoked: true,
        },
        undefined,
      ),
      retired: true,
    },
    202,
  );
}

/**
 * @route POST /api/v3/users/:agent/reassign
 * Hand one of your agents to another of yours (docs/api/accounts.md): `{to}`, the other's login.
 * Each by its owner and its key (4), then auth's POST /tree/children/:id/reassign at the caller's
 * own Account on the caller's seal (1), which decides: both its direct reports, `to` live, the budget
 * somewhere to go. The move runs in auth's saga. 202 the two logins.
 */
async function postReassign(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const body = await bodyOf(call.request);
  requireKnown(body, ["to"], "");
  const to = body["to"];
  const slash = typeof to === "string" ? to.indexOf("/") : -1;
  if (typeof to !== "string" || slash <= 0 || slash === to.length - 1)
    throw new HttpError({
      status: 422,
      type: "validation",
      message: 'to: the agent to hand it to, by login ("owner/name")',
    });
  const caller = await signedIn(call);
  const by = caller.principal?.id;
  if (by === undefined)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "Only a person or an agent hands on agents it made",
    });
  const directory = call.directory;
  const access = { AccountDomain: call.env.AccountDomain, token: caller.seal };
  const keyOf = async (o: string, n: string) => {
    const account = await accountByLogin(directory, o);
    if (account === undefined) throw notFound();
    return await resolveAgent(access, { accountId: account.id }, n);
  };
  const [agent, other] = await Promise.all([
    keyOf(owner, name),
    keyOf(to.slice(0, slash), to.slice(slash + 1)),
  ]);
  await reassignAgent(access, { accountId: by }, agent.accountId, {
    to: other.accountId,
  });
  return json({ agent: owner + "/" + name, to }, 202);
}

/**
 * @route POST /api/v3/users/:agent/adopt
 * Adopt an agent (docs/api/accounts.md): the caller becomes its creator, heading its chain: auth's
 * PUT /creator at its Account on the caller's seal, which decides who may (its person owner or an
 * owner of the org that owns it, on a full credential) and refuses a retired one (409). Again,
 * nothing changes. 200 the agent, with `creator` and `chain` by login, and its tokens that ended with it.
 */
async function postAdopt(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const caller = await signedIn(call);
  const directory = call.directory;
  const o = await accountByLogin(directory, owner);
  if (o === undefined) throw notFound();
  const access = { AccountDomain: call.env.AccountDomain, token: caller.seal };
  const key = await resolveAgent(access, { accountId: o.id }, name);
  const adopted = await setCreator(
    access,
    { accountId: key.accountId },
    { creatorId: caller.principal?.id ?? 0 },
  );
  const named = await namedByIds(directory, [
    adopted.creatorId,
    ...adopted.chain,
    ...adopted.endedTokens.flatMap((t) =>
      t.madeBy === null ? [] : [t.madeBy],
    ),
  ]);
  const login = (id: number): string | null =>
    named.agents.get(id)?.login ?? named.accounts.get(id)?.login ?? null;
  return json({
    ...agentAnswer(call, key, undefined),
    creator: login(adopted.creatorId),
    chain: adopted.chain.map(login),
    ended_tokens: adopted.endedTokens.map((t) => ({
      name: t.name,
      made_by: t.madeBy === null ? null : login(t.madeBy),
      last_used_at:
        t.lastUsedAt === null ? null : new Date(t.lastUsedAt).toISOString(),
    })),
  });
}

export {
  deleteAdminUser,
  getAgentStarts,
  deleteAgentEverywhere,
  getAgentEverywhere,
  postAgentRepositories,
  putAgentStarts,
  postAdminOrganization,
  postAdminUser,
  postAgent,
  postAgentState,
  postAdopt,
  postPlaceholder,
  postReassign,
  deleteImpersonationTokens,
  postImpersonationToken,
  postRetire,
};
