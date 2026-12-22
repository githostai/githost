// The session-apps aspect's HTTP handlers, at an agent's object.
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as SessionAppsOps from "./session-apps-ops.ts";

/** PUT /session/:id/apps. */
async function putApps(
  access: Account.ContextAccess,
  session: string,
  request: Request,
): Promise<Response> {
  const body = await AccountOps.readJson(request);
  return AccountOps.json(SessionAppsOps.put(access, session, body, Date.now()));
}

/** GET /session/apps. */
async function getApps(access: Account.ContextAccess): Promise<Response> {
  return AccountOps.json(await SessionAppsOps.read(access));
}

export { getApps, putApps };
