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

export type { Deletion };
export { deleteOrg, getDeletion, restoreOrg };
