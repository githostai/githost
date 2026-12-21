// The agents aspect's routes (backend-routing): at an agent's own object, its grant; at an
// owner's, its agents.
import { HttpError } from "@githost/lib/http-error";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import type * as Agents from "./agents.ts";
import * as AgentsOps from "./agents-ops.ts";
import * as AgentsLeftOps from "./agents-left-ops.ts";

/** GET /grant: the agent itself, its owner, its chain or an administrator. */
async function getGrant(access: Account.ContextAccess): Promise<Response> {
  return AccountOps.json(await AgentsOps.getGrant(access));
}

/** PUT /grant: its owner sets it, wider or narrower; delivered to the home Tenant before this answers. */
async function putGrant(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const now = Date.now();
  const body = AgentsOps.parseGrantBody(
    await AccountOps.readJson(request),
    now,
  );
  return AccountOps.json(await AgentsOps.setGrant(access, body, now));
}

/** POST /grant/named {repos}: one owner's repositories named for an agent that's made, and given (githost#648). */
async function postGrantNamed(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = await AccountOps.readJson(request);
  const repos = AccountOps.isRecord(body) ? body["repos"] : undefined;
  if (
    !Array.isArray(repos) ||
    !repos.every(
      (id): id is number =>
        typeof id === "number" && Number.isSafeInteger(id) && id > 0,
    )
  )
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "repos: a list of repositories' ids",
    });
  return AccountOps.json(
    await AgentsOps.nameRepositories(access, repos, Date.now()),
  );
}

/** POST /grant/repositories {repoId}: one repository more in the list its grant keeps it to. */
async function postGrantRepository(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = await AccountOps.readJson(request);
  const repoId = AccountOps.isRecord(body) ? body["repoId"] : undefined;
  if (
    typeof repoId !== "number" ||
    !Number.isSafeInteger(repoId) ||
    repoId <= 0
  )
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "repoId: a repository's id",
    });
  return AccountOps.json(
    await AgentsOps.addGrantRepository(access, repoId, Date.now()),
  );
}

/** PUT /may-start {mayStart}: whether the agent may make and start agents (githost#530). */
async function putMayStart(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = await AccountOps.readJson(request);
  const on = AccountOps.isRecord(body) ? body["mayStart"] : undefined;
  if (typeof on !== "boolean")
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "mayStart: true or false",
    });
  return AccountOps.json(await AgentsOps.putMayStart(access, on, Date.now()));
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

/** GET /tree: the agent's place in its tree; its grant to the near. */
async function getTree(access: Account.ContextAccess): Promise<Response> {
  return AccountOps.json(await AgentsOps.getTree(access));
}

/** POST /agents: a person makes an agent of their own. */
async function postAgents(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const now = Date.now();
  const body = AgentsOps.parseAgentCreateBody(
    await AccountOps.readJson(request),
    now,
  );
  return AccountOps.json(await AgentsOps.createAgent(access, body, now), 201);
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

/** GET /agents/:name: the live agent with that name. */
function getAgent(access: Account.ContextAccess, name: string): Response {
  return AccountOps.json(AgentsOps.resolveAgent(access, name));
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
  getGrant,
  getTree,
  postAcceptanceAgents,
  postAgents,
  postTokensReplace,
  postGrantNamed,
  postGrantRepository,
  putGrant,
  putMayStart,
  putListed,
};
