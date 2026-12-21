// The audit log's calls to an Account.
import type * as Account from "../account/account.ts";
import * as Client from "../client.ts";
import type * as AuditSignIns from "./audit-sign-ins.ts";

/** `POST /audit/sign-ins` (S(auth, sign-in-changes)): changes to how this person signs in, recorded once each. */
async function postSignInChanges(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: AuditSignIns.SignInChangesBody,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/audit/sign-ins", {
    json: body,
  });
}

export { postSignInChanges };
