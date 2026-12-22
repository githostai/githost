// The claude aspect's routes (backend-routing), at an owner's object: what a container may do with its
// owner's Claude credential.
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as LoginOps from "./claude-login-ops.ts";
import * as ClaudeOps from "./claude-ops.ts";

/** GET /claude: whether agents run in containers here, and whether one named could now. */
async function getHere(
  access: Account.ContextAccess,
  query: URLSearchParams,
): Promise<Response> {
  return AccountOps.json(await ClaudeOps.here(access, query.get("agent")));
}

/** POST /claude/spend: may this agent call Claude. */
async function postSpend(
  access: Account.ContextAccess,
  request: Request,
  query: URLSearchParams,
): Promise<Response> {
  // No body: a start, or a call that spends nothing, such as a token count.
  const text = await request.text();
  const ask = ClaudeOps.parseAsk(
    query,
    text === "" ? null : await AccountOps.readJson(new Response(text)),
  );
  return AccountOps.json(await ClaudeOps.spend(access, ask));
}

/** POST /claude-login/standing: may the container's agent hold its person's login (Claude.LoginStanding). */
async function postLoginStanding(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  // No body: the claim names the agent.
  await request.body?.cancel();
  return AccountOps.json(await LoginOps.standing(access));
}

/** GET /claude-login: whether the person keeps one and which agent holds it (Claude.LoginHolding), for that person. */
async function getLogin(access: Account.ContextAccess): Promise<Response> {
  return AccountOps.json(await LoginOps.holding(access));
}

export { getHere, getLogin, postLoginStanding, postSpend };
