// The removal aspect's typed client (backend-client): one function per route, each one subrequest.
import * as Client from "../client.ts";
import type * as Account from "../account/account.ts";
import type * as Removal from "./removal.ts";

/** `DELETE /`: remove a person nobody ever used, as a site administrator. */
async function removeAccount(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Removal.Answer> {
  const response = await Client.callAccount(access, ref, "DELETE", "/", null);
  return response.json<Removal.Answer>();
}

/** `POST /removed`: at the administrator's own Account, the account they removed (S(auth, "removed")). */
async function recordRemoved(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Removal.Record,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/removed", { json: body });
}

export { removeAccount, recordRemoved };
