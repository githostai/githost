// A site administrator revokes an account and the agents it made:
//
//   POST /api/admin/accounts/:name/revoke {reason?}
//     → 200 {login, organizations_without_owner: [{id, login}], more, complete}
//
// Administrators only: siteAdmin asks auth first, since the Account's own POST /revoke also admits an agent's owner. The name is a person's login or
// an agent's `owner/name` (one segment, `owner%2Fname`), read from the directory's primary;
// 404 for no such live account. Then the Account's POST /revoke on
// the caller's seal, where the Account asks the caller's own Account once more and marks the revoke
// an administrator's, which only an administrator undoes. The answer names the organizations a
// person's revoke leaves with no owner who can act (admin-owners.ts). Subrequests: the caller's
// (CALLER_CALLS), auth's site-admin (1), the directory (1), the Account (1).
import { revokeAccount } from "@githost/auth/agents-client";
import {
  accountsByLoginsQuery,
  agentsByLoginsQuery,
  primary,
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import { siteAdmin, type AdminCall } from "./admin-ops.ts";

/** The longest name asked for: an agent's `owner/name` (100 for each). */
const MAX_NAME = 201;

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

/** A live account's id by a person's login or an agent's `owner/name`: one primary read. */
async function liveAccountId(call: AdminCall, name: string): Promise<number> {
  if (name === "" || name.length > MAX_NAME) return notFound();
  const isAgent = name.includes("/");
  const [accounts, agents] = await primary(call.directory, [
    accountsByLoginsQuery(isAgent ? [] : [name]),
    agentsByLoginsQuery(isAgent ? [name] : []),
  ] as const);
  const account = accounts[0];
  if (account !== undefined && account.retired_at === null) return account.id;
  return agents[0]?.id ?? notFound();
}

/**
 * @route POST /api/admin/accounts/:name/revoke
 */
async function postAccountRevoke(
  call: AdminCall,
  name: string,
): Promise<Response> {
  const { caller, reason } = await siteAdmin(call);
  const accountId = await liveAccountId(call, name);
  const { withoutOwner } = await revokeAccount(
    { AccountDomain: call.env.AccountDomain, token: caller.seal, reason },
    { accountId },
  );
  return Response.json({
    login: name,
    organizations_without_owner: withoutOwner?.organizations ?? [],
    more: withoutOwner?.more ?? false,
    complete: withoutOwner?.complete ?? true,
  });
}

export { postAccountRevoke };
