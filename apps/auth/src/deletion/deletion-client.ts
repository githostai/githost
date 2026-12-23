// The deletion aspect's typed client (backend-client). One function per route in routes.ts, each one
// subrequest, at an organization's Account. The caller passes the credential the route accepts as
// `access.token`.

import * as Client from "../client.ts";
import type * as Account from "../account/account.ts";
import type * as Deletion from "./deletion.ts";

/** `GET /deletion`: the mark, or `{deletion: null}`; 404 to anyone outside a deleted organization. */
async function getDeletion(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Deletion.View> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/deletion",
    null,
  );
  return response.json<Deletion.View>();
}

/** `PUT /deletion`: an owner signed in deletes the organization; answers as GET. */
async function deleteOrg(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Deletion.View> {
  const response = await Client.callAccount(
    access,
    ref,
    "PUT",
    "/deletion",
    null,
  );
  return response.json<Deletion.View>();
}

/** `DELETE /deletion`: an owner signed in restores it within its window; answers as GET. */
async function restoreOrg(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Deletion.View> {
  const response = await Client.callAccount(
    access,
    ref,
    "DELETE",
    "/deletion",
    null,
  );
  return response.json<Deletion.View>();
}

/** `PUT /agents-stopped`: an owner signed in stops the organization's working agents, their work pushed. */
async function stopAgents(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<void> {
  await Client.callAccount(access, ref, "PUT", "/agents-stopped", null);
}

/**
 * `PUT /org-stopped`, at an organization's agent (`S(auth, org-deleted)` acting for the organization):
 * stopped if it has a session open, its work pushed.
 */
async function agentStopped(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: { readonly org: string },
): Promise<void> {
  await Client.callAccount(access, ref, "PUT", "/org-stopped", { json: body });
}

/**
 * `PUT /org-deleted`, at an organization's agent (`S(auth, org-deleted)` acting for the organization):
 * stopped and revoked; whether the deletion revoked it.
 */
async function agentDeleted(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: { readonly org: string; readonly at: number },
): Promise<Deletion.AgentAnswer> {
  const response = await Client.callAccount(
    access,
    ref,
    "PUT",
    "/org-deleted",
    { json: body },
  );
  return response.json<Deletion.AgentAnswer>();
}

/**
 * `DELETE /org-deleted`, at an organization's agent: un-revoked, its stop standing. `sure`: the delete heard
 * that it revoked this one; if not, the agent goes by what it kept itself.
 */
async function agentRestored(
  access: Client.AccountAccess,
  ref: Account.Ref,
  known: { readonly sure: boolean },
): Promise<void> {
  await Client.callAccount(
    access,
    ref,
    "DELETE",
    known.sure ? "/org-deleted" : "/org-deleted?sure=0",
    null,
  );
}

/**
 * `PUT /org-removed`, at an organization's agent (`S(auth, org-removed)` acting for the organization): it goes for
 * good, a step each time it's asked, until it's gone. 404 once it is.
 */
async function agentRemoved(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Deletion.AgentRemoved,
): Promise<Deletion.AgentRemovedAnswer> {
  const response = await Client.callAccount(
    access,
    ref,
    "PUT",
    "/org-removed",
    { json: body },
  );
  return response.json<Deletion.AgentRemovedAnswer>();
}

export type { Deletion };
export {
  agentDeleted,
  agentRemoved,
  agentRestored,
  agentStopped,
  deleteOrg,
  getDeletion,
  restoreOrg,
  stopAgents,
};
