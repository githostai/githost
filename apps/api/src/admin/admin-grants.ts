// A site administrator gives someone a role on a repository at once:
//
//   PUT /api/admin/repos/<owner%2Fname>/grants/<login> {role, refs?, paths?, reason?}
//     → 200 {name, role, permission, refs, paths}
//
// The grant is written with no invitation: a person, or another owner's agent, has it at once.
// That is the whole difference from a repository admin's own PUT, so only a site administrator
// may ask (siteAdmin: a person on their own full credential whom auth says is one), and only api's
// S(api, admin) opens the Tenant's by-admin route.
//
// Checked as main checked, in an order that refuses before any read it needn't make: the caller
// (401, 403), the repository's name (404), the body (400: role, ref patterns, paths), then the
// repository and the grantee from the directory's primary, since the administrator may have
// just made them (404 for no such repository; 404 "no such user or agent" for none, an organization or a
// retired account). An agent is named `owner/name`.
//
// Subrequests: the caller's (CALLER_CALLS), auth's site-admin (1), the directory's primary twice
// (the repository and grantee; then its Tenant), the Tenant's by-admin write (1). The Tenant reads an
// agent's home from the directory itself when it doesn't know it.
import {
  accountsByLoginsQuery,
  agentsByLoginsQuery,
  primary,
  repoByNameQuery,
  repoTenantQuery,
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import { parsePaths } from "@githost/repo/paths";
import { normalizePattern, validPattern } from "@githost/repo/patterns";
import * as TenantClient from "@githost/repo/tenant";
import { unknownFields } from "@githost/rest/body";
import { serviceClaim } from "../claims/service-claims.ts";
import { siteAdmin, type AdminCall } from "./admin-ops.ts";

type Role = TenantClient.Reach.Role;

/** The longest login asked for, an agent's `owner/name` included. */
const MAX_LOGIN = 201;

const badRequest = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

const notFound = (message: string): never => {
  throw new HttpError({ status: 404, type: "not-found", message });
};

function isRecord(v: unknown): v is Readonly<Record<string, unknown>> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** One of the five roles. */
function roleOf(v: unknown): Role {
  return TenantClient.Reach.isRole(v)
    ? v
    : badRequest("role must be one of read, triage, write, maintain, admin");
}

/** Ref patterns, normalized; null (every ref) when absent; 400 when malformed. */
function refsOf(v: unknown): readonly string[] | null {
  if (v === undefined || v === null) return null;
  return Array.isArray(v) && v.length > 0 && v.every(validPattern)
    ? v.map(normalizePattern)
    : badRequest("refs must be a non-empty list of ref patterns, or null");
}

/** Folders and files, normalized; null (every path) when absent; 400 when malformed. */
function pathsOf(v: unknown): readonly string[] | null {
  if (v === undefined || v === null) return null;
  const p = parsePaths(v, "paths");
  return typeof p === "string" ? badRequest(p) : p;
}

async function readGrant(
  request: Request,
): Promise<TenantClient.Reach.GrantPut> {
  let v: unknown;
  try {
    v = await request.json();
  } catch {
    return badRequest("body must be a JSON object");
  }
  if (!isRecord(v)) return badRequest("body must be a JSON object");
  const unknown = unknownFields(v, ["role", "refs", "paths", "reason"]);
  if (unknown !== undefined) return badRequest(unknown);
  return {
    role: roleOf(v["role"]),
    refs: refsOf(v["refs"]),
    paths: pathsOf(v["paths"]),
  };
}

/** `owner/name`, or undefined when it isn't one. */
function repoNameOf(
  full: string,
): { readonly owner: string; readonly name: string } | undefined {
  const slash = full.indexOf("/");
  if (
    slash <= 0 ||
    slash !== full.lastIndexOf("/") ||
    slash === full.length - 1
  )
    return undefined;
  return { owner: full.slice(0, slash), name: full.slice(slash + 1) };
}

/**
 * @route PUT /api/admin/repos/:repo/grants/:login
 */
async function putGrant(
  call: AdminCall,
  full: string,
  login: string,
): Promise<Response> {
  const { caller, req, reason } = await siteAdmin(call);
  const named = repoNameOf(full);
  if (named === undefined) return notFound("Not Found");
  const grant = await readGrant(call.request);
  if (login === "" || login.length > MAX_LOGIN)
    return notFound("no such user or agent");

  const directory = call.directory;
  const isAgent = login.includes("/");
  const [repos, accounts, agents] = await primary(directory, [
    repoByNameQuery(named.owner, named.name),
    accountsByLoginsQuery(isAgent ? [] : [login]),
    agentsByLoginsQuery(isAgent ? [login] : []),
  ] as const);
  const repo = repos[0];
  if (repo === undefined) return notFound("Not Found");
  const person = accounts[0];
  const agent = agents[0];
  const grantee =
    person !== undefined
      ? person.type === "Organization" || person.retired_at !== null
        ? undefined
        : { id: person.id, login: person.login }
      : agent !== undefined
        ? { id: agent.id, login: agent.owner + "/" + agent.name }
        : undefined;
  if (grantee === undefined) return notFound("no such user or agent");

  const [tenants] = await primary(directory, [
    repoTenantQuery(repo.id),
  ] as const);
  await TenantClient.putAccessByAdmin(
    {
      TenantDomain: call.env.TenantDomain,
      reason,
      token: await serviceClaim(
        call.env.SERVICE_KEYS,
        {
          callee: "repo",
          purpose: "admin",
          acting: { kind: "for", id: caller.principal.id },
          rid: req.rid,
        },
        req.now,
      ),
    },
    { tenantId: tenants[0]?.tenant ?? repo.owner_id },
    repo.id,
    grantee.id,
    grant,
  );
  return Response.json({
    name: grantee.login,
    role: grant.role,
    refs: grant.refs,
    paths: grant.paths,
  });
}

export { putGrant };
