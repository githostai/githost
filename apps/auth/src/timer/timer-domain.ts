// The timer aspect's route (backend-routing), at an agent's own object.
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as TimerOps from "./timer-ops.ts";

/** PUT /timers. */
async function putTimers(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = TimerOps.parseSyncBody(await AccountOps.readJson(request));
  return AccountOps.json(TimerOps.sync(access, body, Date.now()));
}

export { putTimers };
