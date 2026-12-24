// The agents aspect's routes (backend-routing): at an agent's own object, what it may start and is
// given; at an owner's, its agents.
import { HttpError } from "@githost/lib/http-error";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import type * as Agents from "./agents.ts";
import * as AgentsOps from "./agents-ops.ts";
import * as AgentsLeftOps from "./agents-left-ops.ts";

/** GET /starts: whether the agent may start agents, and on what. */
async function getStarts(access: Account.ContextAccess): Promise<Response> {
  return AccountOps.json(await AgentsOps.getStarts(access));
}

/** PUT /starts {mayStart?, models?, effort?}: the same, set (githost#236, #530). */
async function putStarts(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = AgentsOps.parseStartsBody(await AccountOps.readJson(request));
  return AccountOps.json(await AgentsOps.putStarts(access, body, Date.now()));
}

/** POST /repositories {role, repos}: given to an agent that's made (githost#648). */
async function postRepositories(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const given = AgentsOps.parseGiven(await AccountOps.readJson(request));
  if (given === null)
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "Expected {role, repos}",
    });
  return AccountOps.json(await AgentsOps.giveRepositories(access, given));
}

/** POST /tokens/replace: at an agent, one new token in place of every one it had. */
async function postTokensReplace(
  access: Account.ContextAccess,
): Promise<Response> {
  return AccountOps.json(
    await AgentsOps.replaceTokens(access, Date.now()),
    201,
  );
}

/** GET /tree: the agent's place in its tree. */
async function getTree(access: Account.ContextAccess): Promise<Response> {
  return AccountOps.json(await AgentsOps.getTree(access));
}

/** POST /agents: a person makes an agent of their own. */
async function postAgents(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = AgentsOps.parseAgentCreateBody(
    await AccountOps.readJson(request),
  );
  return AccountOps.json(
    await AgentsOps.createAgent(access, body, Date.now()),
    201,
  );
}

/** POST /agents/placeholders: at an organization, a placeholder for an identity from before githost. */
async function postPlaceholders(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const made = await AgentsOps.makePlaceholder(
    access,
    await AccountOps.readJson(request),
    Date.now(),
  );
  return AccountOps.json(made, made.created ? 201 : 200);
}

/** POST /agents/by-admin: at the owner, an agent a site administrator makes for them. */
async function postAgentByAdmin(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = AgentsOps.parseAdminCreateBody(
    await AccountOps.readJson(request),
  );
  return AccountOps.json(
    await AgentsOps.makeByAdmin(access, body, Date.now()),
    201,
  );
}

/** POST /acceptance/agents: at the acceptance org, an agent of the acceptance interface. */
async function postAcceptanceAgents(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = AgentsOps.parseAcceptanceAgentBody(
    await AccountOps.readJson(request),
  );
  return AccountOps.json(
    await AgentsOps.createAcceptanceAgent(access, body, Date.now()),
    201,
  );
}

/**
 * GET /agents: a page of the owner's agents by name; with ?tree, of a tree of them; with
 * ?sort=tree|changed, of their listing rows.
 */
async function getAgents(
  access: Account.ContextAccess,
  url: URL,
): Promise<Response> {
  return AccountOps.json(
    url.searchParams.has("tree")
      ? await AgentsOps.listTree(access, url.searchParams)
      : await AgentsOps.listAgents(access, url.searchParams),
  );
}

/** GET /tree/named: the owner's agents with part of a name in theirs. */
async function getNamed(
  access: Account.ContextAccess,
  url: URL,
): Promise<Response> {
  return AccountOps.json(await AgentsOps.listNamed(access, url.searchParams));
}

/** GET /agents/:name: the live agent with that name. */
function getAgent(access: Account.ContextAccess, name: string): Response {
  return AccountOps.json(AgentsOps.resolveAgent(access, name));
}

/** GET /tree/room, at the owner: 204 where a revoked agent may come back, else why not. */
function getRoom(access: Account.ContextAccess): Response {
  AgentsOps.requireRoomBack(access);
  return new Response(null, { status: 204 });
}

/** PUT /agents/listed, at the owner: an agent's row in the owner's list. */
async function putListed(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const mark = AgentsOps.parseListedMark(await AccountOps.readJson(request));
  return AccountOps.json(await AgentsOps.markListed(access, mark));
}

/**
 * POST /agents/member-left and /agents/owner-demoted `{memberId, at}`: a member left this
 * organization, or an owner of it became a member (agents-left-ops.ts).
 */
async function postStandingLost(
  access: Account.ContextAccess,
  request: Request,
  lost: Agents.StandingLost,
): Promise<Response> {
  const body = AgentsOps.parseStandingLost(await AccountOps.readJson(request));
  AgentsLeftOps.memberLeft(access.context, lost, body, Date.now());
  return new Response(null, { status: 204 });
}

export {
  postAgentByAdmin,
  postPlaceholders,
  postStandingLost,
  getAgent,
  getAgents,
  getNamed,
  getRoom,
  getStarts,
  getTree,
  postAcceptanceAgents,
  postAgents,
  postTokensReplace,
  postRepositories,
  putStarts,
  putListed,
};
