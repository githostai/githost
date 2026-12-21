// The notice aspect's typed client (backend-client): one function per service route, each one
// subrequest. The caller passes the service claim the route accepts as `access.token`.
import type * as Inbound from "@githost/lib/inbound";
import * as Client from "../client.ts";
import type * as Account from "../account/account.ts";
import type * as Codespace from "../codespace/codespace.ts";

/** `POST /notices/usage` at the payer (`S(auth, usage-notice)`): its people hear the crossing. */
async function usageNotice(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Inbound.UsageNoticeMessage,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/notices/usage", {
    json: body,
  });
}

/** `POST /notices/codespace-save` at a repository's owner (`S(auth, codespace-save)`): its people hear it. */
async function codespaceSaveNotice(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Codespace.SaveNotice,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/notices/codespace-save", {
    json: body,
  });
}

export { codespaceSaveNotice, usageNotice };
