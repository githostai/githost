// Typed calls to an agent's Account about its stop.
import * as Client from "../client.ts";
import type * as Account from "../account/account.ts";
import type * as Stop from "./stop.ts";

/** `GET /stop/standing`: whether the agent the engine's `key` claim (`access.token`) names may use its keys now. */
async function keyStanding(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Stop.KeyStanding> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/stop/standing",
    null,
  );
  return response.json<Stop.KeyStanding>();
}

export { keyStanding };
