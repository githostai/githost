// The place aspect's HTTP handlers on an owner's object.
import { HttpError } from "@githost/lib/http-error";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as PlaceOps from "./place-ops.ts";

/** The agent's id in the path; 404 for anything else. */
function agentOf(text: string): number {
  const id = Number(text);
  if (!/^[1-9]\d{0,15}$/.test(text) || !AccountOps.isId(id))
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  return id;
}

/** GET /places/:agentId. */
async function getPlace(
  access: Account.ContextAccess,
  agent: string,
): Promise<Response> {
  return AccountOps.json(await PlaceOps.get(access, agentOf(agent)));
}

/** PUT /places/:agentId. */
async function putPlace(
  access: Account.ContextAccess,
  agent: string,
  request: Request,
): Promise<Response> {
  const agentId = agentOf(agent);
  const choice = PlaceOps.parseChoice(await AccountOps.readJson(request));
  return AccountOps.json(
    await PlaceOps.set(access, agentId, choice, Date.now()),
  );
}

export { getPlace as get, putPlace as put };
