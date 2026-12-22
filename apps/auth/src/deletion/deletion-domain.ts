// The deletion aspect's routes (routes.ts: GET, PUT and DELETE /deletion): an organization deleted by
// an owner, and restored (deletion-ops.ts).
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as TreeOps from "../tree/tree-ops.ts";
import * as DeletionOps from "./deletion-ops.ts";

/** GET /deletion: the mark, or `{deletion: null}`. */
async function getDeletion(access: Account.ContextAccess): Promise<Response> {
  return AccountOps.json(await DeletionOps.view(access));
}

/** PUT /deletion: delete the organization; answers as GET. */
async function putDeletion(access: Account.ContextAccess): Promise<Response> {
  return AccountOps.json(await DeletionOps.remove(access));
}

/** DELETE /deletion: restore it; answers as GET. */
async function deleteDeletion(
  access: Account.ContextAccess,
): Promise<Response> {
  return AccountOps.json(await DeletionOps.restore(access));
}

/** PUT /agents-stopped: stop the organization's working agents, their work pushed. 202. */
async function putAgentsStopped(
  access: Account.ContextAccess,
): Promise<Response> {
  await DeletionOps.pause(access);
  return new Response(null, { status: 202 });
}

/** PUT /org-stopped `{org}`, at an organization's agent: stopped, if it has a session open. 204. */
async function putOrgStopped(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  await TreeOps.stopForOrg(
    access,
    DeletionOps.parseAgentStopped(await AccountOps.readJson(request)),
    Date.now(),
  );
  return new Response(null, { status: 204 });
}

/** PUT /org-deleted `{org, at}`, at an organization's agent: stopped and revoked by its deletion. */
async function putOrgDeleted(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  return AccountOps.json(
    await TreeOps.revokeForOrg(
      access,
      DeletionOps.parseAgentDeleted(await AccountOps.readJson(request)),
      Date.now(),
    ),
  );
}

/** DELETE /org-deleted, at an organization's agent: given back by its restore (`sure=0`: only if it knows the deletion revoked it). 204. */
async function deleteOrgDeleted(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const sure = new URL(request.url).searchParams.get("sure") !== "0";
  await TreeOps.restoreForOrg(access, sure, Date.now());
  return new Response(null, { status: 204 });
}

export {
  deleteDeletion,
  deleteOrgDeleted,
  getDeletion,
  putAgentsStopped,
  putDeletion,
  putOrgDeleted,
  putOrgStopped,
};
