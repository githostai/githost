// The agents aspect's typed client (backend-client).
// One function per route in routes.ts, each one subrequest. The caller passes the credential the
// route accepts as `access.token`: a seal it minted, or a raw credential on the exchange routes.

import type * as Audit from "@githost/lib/audit";
import * as Client from "../client.ts";
import { query, segment } from "../client.ts";
import type * as Account from "../account/account.ts";
import type * as Agents from "./agents.ts";

/** `GET /agents/:name`: `owner/name` to the agent, at the owner's object. */
async function resolveAgent(
  access: Client.AccountAccess,
  ref: Account.Ref,
  name: string,
): Promise<Agents.Key> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/agents/" + segment(name),
    null,
  );
  return response.json<Agents.Key>();
}

/** `GET /tree`: the agent's place in its tree; its grant and narrowings only for the near. */
async function getTree(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Agents.Tree> {
  const response = await Client.callAccount(access, ref, "GET", "/tree", null);
  return response.json<Agents.Tree>();
}

/** `GET /grant`: the agent's grant and its version, and what it covers (AgentsOps.coverOf). */
async function getGrant(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Agents.GrantAnswer> {
  const response = await Client.callAccount(access, ref, "GET", "/grant", null);
  return response.json<Agents.GrantAnswer>();
}

/** `PUT /grant`: set the agent's grant, wider or narrower, on the version read (409 `grant-changed`); answers once its home Tenant has the new version. */
async function setGrant(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Agents.GrantBody,
): Promise<Agents.GrantView> {
  const response = await Client.callAccount(access, ref, "PUT", "/grant", {
    json: body,
  });
  return response.json<Agents.GrantView>();
}

/**
 * `POST /grant/repositories`: one repository more in the list the agent's grant keeps it to, on the seal of
 * whoever may set its grant; as it stands where it needs nothing. Its other limits, and the agents below, stay.
 */
async function addGrantRepository(
  access: Client.AccountAccess,
  ref: Account.Ref,
  repoId: number,
): Promise<Agents.GrantView> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/grant/repositories",
    { json: { repoId } },
  );
  return response.json<Agents.GrantView>();
}

/**
 * `POST /grant/named`: one owner's repositories named for an agent that's made, checked, added to its grant and
 * given, on the seal of whoever may set its grant (githost#648).
 */
async function nameRepositories(
  access: Client.AccountAccess,
  ref: Account.Ref,
  repos: readonly number[],
): Promise<Agents.NamedView> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/grant/named",
    { json: { repos } },
  );
  return response.json<Agents.NamedView>();
}

/** `PUT /may-start`: whether the agent may make and start agents (githost#530). */
async function setMayStart(
  access: Client.AccountAccess,
  ref: Account.Ref,
  mayStart: boolean,
): Promise<{ readonly mayStart: boolean }> {
  const response = await Client.callAccount(access, ref, "PUT", "/may-start", {
    json: { mayStart },
  });
  return response.json<{ readonly mayStart: boolean }>();
}

/** `POST /agents`: create an owned agent; its first token is shown once. */
async function createAgent(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Agents.CreateBody,
): Promise<Agents.Created> {
  const response = await Client.callAccount(access, ref, "POST", "/agents", {
    json: body,
  });
  return response.json<Agents.Created>();
}

/** `POST /agents` with no first token: for a caller that starts the agent and shows nobody one. */
async function createAgentWithoutToken(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Omit<Agents.CreateBody, "firstToken">,
): Promise<Agents.CreatedWithoutToken> {
  const response = await Client.callAccount(access, ref, "POST", "/agents", {
    json: { ...body, firstToken: false },
  });
  return response.json<Agents.CreatedWithoutToken>();
}

/**
 * `POST /agents/placeholders`: at an organization, a placeholder agent for an identity from before
 * githost, made already retired (201), or the one there already (200). 409 names a real agent of
 * that name.
 */
async function makePlaceholder(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Agents.PlaceholderBody,
): Promise<Agents.PlaceholderMade> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/agents/placeholders",
    { json: body },
  );
  return response.json<Agents.PlaceholderMade>();
}

/** `POST /acceptance/agents`: at the acceptance org, an agent of the acceptance interface (auth `acceptance`). */
async function createAcceptanceAgent(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: { readonly name: string },
): Promise<Agents.Created> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/acceptance/agents",
    { json: body },
  );
  return response.json<Agents.Created>();
}

/** `GET /agents`: a page of the owner's agents by name. */
async function listAgents(
  access: Client.AccountAccess,
  ref: Account.Ref,
  q: {
    readonly after: string | null;
    readonly limit: number | null;
    readonly creator: number | null;
    /** Agents to pass over first. */
    readonly skip?: number | null;
  },
): Promise<Agents.Page> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/agents" + query(q),
    null,
  );
  return response.json<Agents.Page>();
}

/** `GET /agents?tree=1`: a page of the agents below `under` (or from the top), nested. */
async function agentTree(
  access: Client.AccountAccess,
  ref: Account.Ref,
  q: {
    readonly under: number | null;
    readonly depth: number | null;
    readonly after: string | null;
    readonly limit: number | null;
  },
): Promise<Agents.TreePage> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/agents" + query({ tree: 1, ...q }),
    null,
  );
  return response.json<Agents.TreePage>();
}

/** `POST /revoke`: revoke this account and the agents it made. `above`: a cascade's, the act it's part of. */
async function revokeAccount(
  access: Client.AccountAccess,
  ref: Account.Ref,
  above: Audit.Cause | null = null,
): Promise<Agents.Revoked> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/revoke",
    above === null ? null : { json: above },
  );
  return response.json<Agents.Revoked>();
}

/** `POST /agents/by-admin`: at the owner, an agent a site administrator makes for them (S(api, admin)). */
async function makeAgentByAdmin(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Agents.AdminCreateBody,
): Promise<Agents.AdminMade> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/agents/by-admin",
    { json: body },
  );
  return response.json<Agents.AdminMade>();
}

/** `POST /restore`: restore a revoked agent, with a new token shown once. */
async function restoreAgent(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Agents.Restored> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/restore",
    null,
  );
  return response.json<Agents.Restored>();
}

/** `POST /tokens/replace`: one new token in place of every one the agent had, shown once. */
async function replaceAgentTokens(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Agents.Replaced> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/tokens/replace",
    null,
  );
  return response.json<Agents.Replaced>();
}

/** `POST /retire`: retire an agent, and whether it was already; the hand-back runs after. */
async function retireAgent(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Agents.RetireBody,
): Promise<Agents.RetireAnswer> {
  const response = await Client.callAccount(access, ref, "POST", "/retire", {
    json: body,
  });
  return response.json<Agents.RetireAnswer>();
}

/** `PUT /creator`: adopt an agent; its new creator and chain. */
async function setCreator(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Agents.CreatorBody,
): Promise<Agents.Adopted> {
  const response = await Client.callAccount(access, ref, "PUT", "/creator", {
    json: body,
  });
  return response.json<Agents.Adopted>();
}

/** `PUT /agents/listed`, at the owner: an agent's row in its owner's list (auth `tree`, for the agent). */
async function markAgentListed(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Agents.ListedMark,
): Promise<Agents.ListedMarked> {
  const response = await Client.callAccount(
    access,
    ref,
    "PUT",
    "/agents/listed",
    { json: body },
  );
  return response.json<Agents.ListedMarked>();
}

/** `POST /tree/children`: a creator records a child (auth `tree`). */
async function addChild(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Agents.ChildBody,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/tree/children", {
    json: body,
  });
}

/** `POST /tree/making`: the agent making a child checks and records it (auth `tree`). */
async function startMaking(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Agents.MakingBody,
): Promise<Agents.Making> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/tree/making",
    { json: body },
  );
  return response.json<Agents.Making>();
}

/** `DELETE /tree/making/:id`: a child that wasn't made after all (auth `tree`). */
async function cancelMaking(
  access: Client.AccountAccess,
  ref: Account.Ref,
  childId: string,
): Promise<void> {
  await Client.callAccount(
    access,
    ref,
    "DELETE",
    "/tree/making/" + segment(childId),
    null,
  );
}

/** `POST /tree/narrow`: a creator's narrower grant reaches the child (auth `tree`, for the creator). */
async function narrowAgent(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Agents.NarrowBody,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/tree/narrow", {
    json: body,
  });
}

/** `POST /tree/rechain`: a retiring creator moves its child up (auth `tree`, for the creator). */
async function rechainAgent(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Agents.RechainBody,
): Promise<Agents.RechainAnswer> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/tree/rechain",
    {
      json: body,
    },
  );
  return response.json<Agents.RechainAnswer>();
}

/** `POST /tree/children/:id/reassign`: a creator hands a child to another of its own (202). */
async function reassignAgent(
  access: Client.AccountAccess,
  ref: Account.Ref,
  childId: number,
  body: Agents.ReassignBody,
): Promise<Agents.Reassigned> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/tree/children/" + segment(childId) + "/reassign",
    { json: body },
  );
  return response.json<Agents.Reassigned>();
}

/** `DELETE /tree/children/:id`: a creator drops a child (auth `tree`). */
async function dropChild(
  access: Client.AccountAccess,
  ref: Account.Ref,
  id: string,
): Promise<void> {
  await Client.callAccount(
    access,
    ref,
    "DELETE",
    "/tree/children/" + segment(id),
    null,
  );
}

/**
 * `POST /agents/member-left`, or `/agents/owner-demoted`, at an organization (`S(auth, member-left)`):
 * its walk starts.
 */
async function memberLeft(
  access: Client.AccountAccess,
  ref: Account.Ref,
  lost: Agents.StandingLost,
  body: Agents.MemberLeftBody,
): Promise<void> {
  const path =
    lost === "left" ? "/agents/member-left" : "/agents/owner-demoted";
  await Client.callAccount(access, ref, "POST", path, { json: body });
}

export {
  reassignAgent,
  makeAgentByAdmin,
  memberLeft,
  getTree,
  resolveAgent,
  getGrant,
  addGrantRepository,
  nameRepositories,
  setGrant,
  setMayStart,
  createAcceptanceAgent,
  createAgent,
  createAgentWithoutToken,
  agentTree,
  listAgents,
  revokeAccount,
  markAgentListed,
  narrowAgent,
  rechainAgent,
  replaceAgentTokens,
  restoreAgent,
  makePlaceholder,
  retireAgent,
  setCreator,
  addChild,
  startMaking,
  cancelMaking,
  dropChild,
};
