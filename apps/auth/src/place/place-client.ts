// Typed calls to the place aspect, at an owner's object.
import type * as Account from "../account/account.ts";
import * as Client from "../client.ts";
import type * as Place from "./place.ts";

/** `GET /places/:agentId`: where an agent runs, as chosen and as it holds. */
async function getPlace(
  access: Client.AccountAccess,
  owner: Account.Ref,
  agentId: number,
): Promise<Place.View> {
  const response = await Client.callAccount(
    access,
    owner,
    "GET",
    "/places/" + String(agentId),
    null,
  );
  return response.json<Place.View>();
}

/** `PUT /places/:agentId`: choose where an agent runs; null takes the choice back. */
async function setPlace(
  access: Client.AccountAccess,
  owner: Account.Ref,
  agentId: number,
  choice: Place.Choice | null,
): Promise<Place.View> {
  const response = await Client.callAccount(
    access,
    owner,
    "PUT",
    "/places/" + String(agentId),
    { json: choice },
  );
  return response.json<Place.View>();
}

export { getPlace as get, setPlace as set };
