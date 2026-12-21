// An agent's standing told again (githost#200):
// - `POST /api/admin/users/:login/standing` → 204: auth tells the agent's home its run, and its Inbox why
//   a message to it would wait, as they stand, changed or not. How an operator makes those copies again,
//   as after a deploy that added one; nothing else changes. Anyone else's account: nothing.
// A site administrator's (admin-ops.ts siteAdmin: the caller, then auth's word, 403), then the agent's id
// from the directory (404 for no one), then its Account's POST /session/retell on api's `standing` seal
// for the administrator. An agent is named `owner/name`, as one segment (%2F) or two.
//
// Subrequests: the caller's (≤ 2), auth's site-admin (1), the directory (1), the Account (1).
import { retellStanding } from "@githost/auth/session-client";
import { serviceClaim } from "../claims/service-claims.ts";
import { idOf } from "./admin-account.ts";
import { siteAdmin, type AdminCall } from "./admin-ops.ts";

/**
 * @route POST /api/admin/users/:login/standing
 */
async function postStanding(call: AdminCall, login: string): Promise<Response> {
  const who = await siteAdmin(call);
  const accountId = await idOf(call, login);
  const token = await serviceClaim(
    call.env.SERVICE_KEYS,
    {
      callee: "auth",
      purpose: "standing",
      acting: { kind: "for", id: who.caller.principal.id },
      rid: who.req.rid,
    },
    who.req.now,
  );
  await retellStanding(
    { AccountDomain: call.env.AccountDomain, token },
    { accountId },
  );
  return new Response(null, { status: 204 });
}

export { postStanding };
