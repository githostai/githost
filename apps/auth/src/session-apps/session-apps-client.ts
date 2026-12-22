// Typed calls to the session-apps aspect (session-apps.ts), at an agent's Account.
import type * as Account from "../account/account.ts";
import * as Client from "../client.ts";
import type * as SessionApps from "./session-apps.ts";

/** `PUT /session/:id/apps`: what the session has listening, the body as its runner sent it. */
async function put(
  access: Client.AccountStreamAccess,
  agent: Account.Ref,
  session: string,
  bytes: Uint8Array,
): Promise<SessionApps.Taken> {
  const response = await Client.callAccountBytes(
    access,
    agent,
    "PUT",
    "/session/" + encodeURIComponent(session) + "/apps",
    bytes,
  );
  return response.json<SessionApps.Taken>();
}

/** `GET /session/apps`: for one who may open the agent's machine. Throws 404 or 403 for anyone else. */
async function get(
  access: Client.AccountAccess,
  agent: Account.Ref,
): Promise<SessionApps.Held | null> {
  const response = await Client.callAccount(
    access,
    agent,
    "GET",
    "/session/apps",
    null,
  );
  return response.json<SessionApps.Held | null>();
}

export { get, put };
