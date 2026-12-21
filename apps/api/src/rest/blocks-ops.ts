// Blocking a person (githost/githost#363) at GitHub's paths (docs/api/v3.md "Blocking users"):
//
//   GET    /user/blocks                  → the people the caller blocks
//   GET    /user/blocks/:username        → 204 blocked, 404 not
//   PUT    /user/blocks/:username        → 204
//   DELETE /user/blocks/:username        → 204
//   GET    /orgs/:org/blocks             → the people the organization blocks (its owners)
//   GET    /orgs/:org/blocks/:username   → 204 blocked, 404 not (its owners)
//   PUT    /orgs/:org/blocks/:username   → 204 (its owners)
//   DELETE /orgs/:org/blocks/:username   → 204 (its owners)
//
// The list is the owner's Tenant's (tenant/blocks), on the caller's own seal: the Tenant decides who may
// read or change it and refuses a block of someone with a standing there (422). api resolves the names in
// one directory batch and refuses an organization, which isn't blocked, and an agent's own list, which it
// doesn't keep: a block is a person's or an organization's. A person's agents are blocked through them,
// and an agent can be blocked by its login (`owner/name`).
//
// Subrequests beyond the caller's (routes.ts adds CALLER_CALLS) are each function's BOUNDS.

import {
  accountsByLoginsQuery,
  agentsByLoginsQuery,
  batch,
  namedByIds,
} from "@githost/directory/read";
import type { Account } from "@githost/github-shapes/users";
import { simpleUser } from "@githost/github-shapes/users";
import { HttpError } from "@githost/lib/http-error";
import type { Deps } from "@githost/rest/deps";
import * as TenantClient from "@githost/repo/tenant";
import { READ_METER, WRITE_METER, depsOf, type RestCall } from "./rest-ops.ts";
import { json } from "./rest-http.ts";

/** Each route's subrequests beyond the caller's. */
const BOUNDS = {
  /** The organization's name (an org's list), the Tenant's list, the names of whom it blocks. */
  listBlocks: 3,
  /** One directory batch, the Tenant. */
  block: 2,
} as const;

/** The longest login asked for: an agent's `owner/name` at its longest. */
const MAX_LOGIN = 100;

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

/** Whose list: the organization named, or the caller's own (a person's; an agent keeps none). */
type Whose = { readonly org: string } | "mine";

/** The caller's own Tenant, for a person: an agent keeps no list of its own. */
function ownTenant(deps: Deps): number {
  const viewer = deps.viewer;
  if (viewer === undefined)
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "Requires authentication",
    });
  if (viewer.ownerId !== undefined && viewer.ownerId !== null)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message:
        "An agent keeps no list of people it blocks: whoever it acts for does",
    });
  return viewer.accountId;
}

/**
 * Whose Tenant, and the account `login` names, in one directory batch: 404 for no such organization or
 * login, 422 for an organization asked to be blocked.
 */
async function resolve(
  deps: Deps,
  whose: Whose,
  login: string,
): Promise<{ readonly tenantId: number; readonly target: Account }> {
  if (login === "" || login.length > MAX_LOGIN) return notFound();
  if (whose !== "mine" && (whose.org === "" || whose.org.length > MAX_LOGIN))
    return notFound();
  const agent = login.includes("/");
  const names = [
    ...(whose === "mine" ? [] : [whose.org]),
    ...(agent ? [] : [login]),
  ];
  const [accounts, agents] = await batch(deps.directory, [
    accountsByLoginsQuery(names),
    agentsByLoginsQuery(agent ? [login] : []),
  ] as const);
  let tenantId: number;
  if (whose === "mine") tenantId = ownTenant(deps);
  else {
    const org = accounts.find((a) => a.asked === whose.org.toLowerCase());
    if (org === undefined || org.type !== "Organization") return notFound();
    tenantId = org.id;
  }
  if (agent) {
    const a = agents[0];
    if (a === undefined) return notFound();
    return {
      tenantId,
      target: { id: a.id, login: a.owner + "/" + a.name, type: "Bot" },
    };
  }
  const found = accounts.find(
    (a) => a.asked === login.toLowerCase() && a.retired_at === null,
  );
  if (found === undefined) return notFound();
  if (found.type === "Organization")
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "An organization can't be blocked: block the people in it",
    });
  return {
    tenantId,
    target: { id: found.id, login: found.login, type: "User" },
  };
}

/** @route GET /api/v3/user/blocks, /api/v3/orgs/:org/blocks */
async function listBlocks(call: RestCall, whose: Whose): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  let tenantId: number;
  if (whose === "mine") tenantId = ownTenant(deps);
  else {
    if (whose.org === "" || whose.org.length > MAX_LOGIN) return notFound();
    const [accounts] = await batch(deps.directory, [
      accountsByLoginsQuery([whose.org]),
    ] as const);
    const org = accounts[0];
    if (org === undefined || org.type !== "Organization") return notFound();
    tenantId = org.id;
  }
  const blocks = await TenantClient.listBlocks(deps.tenant, { tenantId });
  if (blocks.length === 0) return json([]);
  const named = await namedByIds(
    deps.directory,
    blocks.map((b) => b.accountId),
  );
  return json(
    blocks.flatMap((b) => {
      const person = named.accounts.get(b.accountId);
      if (person !== undefined)
        return [
          simpleUser(deps.origin, {
            id: person.id,
            login: person.login,
            type: "User",
          }),
        ];
      const agent = named.agents.get(b.accountId);
      return agent === undefined
        ? []
        : [
            simpleUser(deps.origin, {
              id: agent.id,
              login: agent.owner + "/" + agent.name,
              type: "Bot",
            }),
          ];
    }),
  );
}

/** @route GET|PUT|DELETE /api/v3/user/blocks/:username, /api/v3/orgs/:org/blocks/:username */
async function block(
  call: RestCall,
  method: string,
  whose: Whose,
  login: string,
): Promise<Response> {
  const read = method === "GET" || method === "HEAD";
  if (!read && method !== "PUT" && method !== "DELETE")
    throw new HttpError({
      status: 405,
      type: "method-not-allowed",
      message: "Method Not Allowed",
    });
  const deps = await depsOf(call, read ? READ_METER : WRITE_METER);
  const { tenantId, target } = await resolve(deps, whose, login);
  const ref = { tenantId };
  if (read) await TenantClient.blockOf(deps.tenant, ref, target.id);
  else if (method === "PUT")
    await TenantClient.putBlock(deps.tenant, ref, target.id);
  else await TenantClient.deleteBlock(deps.tenant, ref, target.id);
  return new Response(null, { status: 204 });
}

export { BOUNDS, block, listBlocks };
export type { Whose };
