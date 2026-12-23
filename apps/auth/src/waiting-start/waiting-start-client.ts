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

/** `GET /waiting-starts/told`: whether the owner's people have heard that the agent waits (S(auth, "session")). */
async function told(
  access: Client.AccountAccess,
  owner: Account.Ref,
): Promise<WaitingStart.Told> {
  const response = await Client.callAccount(
    access,
    owner,
    "GET",
    "/waiting-starts/told",
    null,
  );
  return response.json<WaitingStart.Told>();
}

/** `DELETE /waiting-starts/:agentId`: the agent's waits asked for by `until` are over, or the one of `key` alone (S(auth, "session")). */
async function end(
  access: Client.AccountAccess,
  owner: Account.Ref,
  agentId: number,
  key: string | null,
  until: number,
): Promise<void> {
  const which = new URLSearchParams({ until: String(until) });
  if (key !== null) which.set("key", key);
  await Client.callAccount(
    access,
    owner,
    "DELETE",
    "/waiting-starts/" + String(agentId) + "?" + which.toString(),
    null,
  );
}

export { end, list, told };
