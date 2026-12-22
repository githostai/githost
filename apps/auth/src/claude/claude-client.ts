// The claude aspect's typed client (backend-client): one function per route in routes.ts, each one
// subrequest.
import * as Client from "../client.ts";
import type * as Account from "../account/account.ts";
import type * as Claude from "./claude.ts";

/** `GET /claude`: whether agents run in containers here and, with `agentId`, whether that one could now. */
async function here(
  access: Client.AccountAccess,
  ref: Account.Ref,
  agentId: number | typeof Claude.NEW_AGENT | null = null,
): Promise<Claude.Here> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    agentId === null ? "/claude" : "/claude?agent=" + String(agentId),
    null,
  );
  return response.json<Claude.Here>();
}

/** `POST /claude/spend`: may the agent the engine's claim (`access.token`) names call Claude. */
async function spend(
  access: Client.AccountAccess,
  ref: Account.Ref,
  ask: Claude.Ask = null,
): Promise<Claude.Spend> {
  // In the address, not the body: a person's object may keep the code from before a deploy for minutes, and that
  // refuses a body it doesn't know, which would be every start.
  const starts = ask !== null && "start" in ask;
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    starts ? "/claude/spend?start=1" : "/claude/spend",
    ask === null || starts ? null : { json: ask },
  );
  return response.json<Claude.Spend>();
}

/** `GET /claude-login`: whether this person keeps a Remote Control login and which agent holds it now. */
async function loginHolding(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Claude.LoginHolding> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/claude-login",
    null,
  );
  return response.json<Claude.LoginHolding>();
}

/** `POST /claude-login/standing`: may the container's agent hold its person's login now. */
async function loginStanding(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Claude.LoginStanding> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/claude-login/standing",
    null,
  );
  return response.json<Claude.LoginStanding>();
}

export { here, loginHolding, loginStanding, spend };
