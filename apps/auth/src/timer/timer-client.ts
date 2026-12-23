// The timer aspect's typed client (backend-client).
import * as Client from "../client.ts";
import type * as Account from "../account/account.ts";
import type * as Timer from "./timer.ts";

/** `PUT /timers`: what the agent's Claude Code holds now. */
async function syncTimers(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Timer.SyncBody,
): Promise<Timer.Synced> {
  const response = await Client.callAccount(access, ref, "PUT", "/timers", {
    json: body,
  });
  return response.json<Timer.Synced>();
}

export { syncTimers };
