// Typed calls to the waiting-start aspect, at an owner's object (backend-client): each one subrequest.
import type * as Account from "../account/account.ts";
import * as Client from "../client.ts";
import type * as WaitingStart from "./waiting-start.ts";

/** `GET /waiting-starts`: the agents a way to run would start. */
async function list(
  access: Client.AccountAccess,
  owner: Account.Ref,
): Promise<WaitingStart.List> {
  const response = await Client.callAccount(
    access,
    owner,
    "GET",
    "/waiting-starts",
    null,
  );
  return response.json<WaitingStart.List>();
}

/** `DELETE /waiting-starts/:agentId`: the agent's waits are over, or the one of `key` alone (S(auth, "session")). */
async function end(
  access: Client.AccountAccess,
  owner: Account.Ref,
  agentId: number,
  key: string | null,
): Promise<void> {
  await Client.callAccount(
    access,
    owner,
    "DELETE",
    "/waiting-starts/" +
      String(agentId) +
      (key === null ? "" : "?key=" + encodeURIComponent(key)),
    null,
  );
}

export { end, list };
