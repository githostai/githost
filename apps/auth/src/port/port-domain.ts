// The port aspect's HTTP handlers: a person's codes and passes at their object, and grants at the machine's:
// an agent's, or the person's own for a codespace of theirs.
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as PortOps from "./port-ops.ts";

/** POST /ports/code. */
async function postCode(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = await AccountOps.readJson(request);
  return AccountOps.json(await PortOps.mintCode(access, body, Date.now()));
}

/** POST /ports/pass. */
async function postPass(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = await AccountOps.readJson(request);
  return AccountOps.json(await PortOps.takePass(access, body, Date.now()));
}

/** POST /ports/check. */
async function postCheck(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  await PortOps.check(access, await AccountOps.readJson(request), Date.now());
  return new Response(null, { status: 204 });
}

/** POST /ports/grant. */
async function postGrant(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = await AccountOps.readJson(request);
  return AccountOps.json(await PortOps.grant(access, body, Date.now()));
}

export { postCheck, postCode, postGrant, postPass };
