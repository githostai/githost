// The deletion aspect's routes (routes.ts: GET, PUT and DELETE /deletion): an organization deleted by
// an owner, and restored (deletion-ops.ts).
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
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

export { deleteDeletion, getDeletion, putDeletion };
