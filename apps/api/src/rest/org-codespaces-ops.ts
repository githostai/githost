// Who may use codespaces on an organization's private and internal repositories, at GitHub's paths
// (docs/api/codespaces.md "An organization's say"). Every one is an owner's, which the org's Tenant
// checks on the caller's own seal; api resolves the logins in one directory read.
//
//   GET    /orgs/:org/codespaces/access                                    → the setting and who is chosen
//   PUT    /orgs/:org/codespaces/access {visibility, selected_usernames}   → 204
//   POST   /orgs/:org/codespaces/access/selected_users {selected_usernames} → 204
//   DELETE /orgs/:org/codespaces/access/selected_users {selected_usernames} → 204
//
// GitHub has no route that reads the setting: the GET is githost's own.
import {
  accountsByIdsQuery,
  accountsByLoginsQuery,
  batch,
} from "@githost/directory/read";
import { simpleUser } from "@githost/github-shapes/users";
import { HttpError } from "@githost/lib/http-error";
import type { Deps } from "@githost/rest/deps";
import { orgNamed } from "@githost/rest/names";
import * as TenantClient from "@githost/repo/tenant";
import { WRITE_METER, bodyOf, depsOf, type RestCall } from "./rest-ops.ts";
import { json } from "./rest-http.ts";

const { MAX_NAMED, VISIBILITIES, isVisibility } = TenantClient.OrgCodespaces;

/** Each route's subrequests beyond the caller's. */
const BOUNDS = {
  // The org by name, its Tenant, and the page's people by id.
  getAccess: 3,
  // The org and everyone named in one batch, and its Tenant.
  putAccess: 2,
  changeUsers: 2,
} as const;

/** The longest login asked for. */
const MAX_LOGIN = 100;

/** GitHub's 422. */
const unprocessable = (message: string): never => {
  throw new HttpError({ status: 422, type: "validation", message });
};

/** `selected_usernames`: at most as many as one call names. */
function usernamesOf(v: unknown): readonly string[] {
  if (
    !Array.isArray(v) ||
    v.length > MAX_NAMED ||
    !v.every(
      (l): l is string =>
        typeof l === "string" && l !== "" && l.length <= MAX_LOGIN,
    )
  )
    return unprocessable(
      `selected_usernames must be a list of at most ${String(MAX_NAMED)} usernames`,
    );
  return v;
}

/**
 * The organization's id and those of the people named, in one directory batch: 404 for no such
 * organization, GitHub's 400 for a username nobody has. Its Tenant refuses anyone who isn't there.
 */
async function orgAndPeople(
  deps: Deps,
  orgLogin: string,
  logins: readonly string[],
): Promise<{
  readonly tenantId: number;
  readonly ids: readonly number[];
}> {
  const missing = (): never => {
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  };
  if (orgLogin === "" || orgLogin.length > MAX_LOGIN) return missing();
  const [[org], people] = await batch(deps.directory, [
    accountsByLoginsQuery([orgLogin]),
    accountsByLoginsQuery(logins),
  ] as const);
  if (org === undefined || org.type !== "Organization") return missing();
  const byLogin = new Map(
    people.flatMap((a) =>
      a.type === "User" && a.retired_at === null
        ? [[a.asked, a.id] as const]
        : [],
    ),
  );
  const unknown = logins.filter((l) => !byLogin.has(l.toLowerCase()));
  if (unknown.length > 0)
    throw new HttpError({
      status: 400,
      type: "no-such-user",
      message: "No person here goes by " + unknown.join(", "),
    });
  return { tenantId: org.id, ids: [...new Set(byLogin.values())] };
}

/** @route GET /api/v3/orgs/:org/codespaces/access */
async function getAccess(call: RestCall, orgLogin: string): Promise<Response> {
  const deps = await depsOf(call);
  const asked = call.url.searchParams.get("cursor") ?? "0";
  if (!/^\d{1,15}$/.test(asked))
    return unprocessable("cursor must be the page before's `next`");
  const org = await orgNamed(deps, orgLogin);
  const page = await TenantClient.codespacesAccess(
    deps.tenant,
    { tenantId: org.id },
    { after: Number(asked), limit: MAX_NAMED },
  );
  const [rows] =
    page.chosen.length === 0
      ? [[]]
      : await batch(deps.directory, [accountsByIdsQuery(page.chosen)]);
  const byId = new Map(rows.map((a) => [a.id, a]));
  return json({
    visibility: page.visibility,
    total_count: page.total,
    selected_users: page.chosen.flatMap((id) => {
      const a = byId.get(id);
      return a === undefined
        ? []
        : [simpleUser(deps.origin, { id, login: a.login, type: a.type })];
    }),
    next: page.next === null ? null : String(page.next),
  });
}

/**
 * GitHub's: `selected_usernames` is who may, and is required, when `visibility` is `selected_members`.
 * With any other it's left alone, and so are the people chosen before.
 *
 * @route PUT /api/v3/orgs/:org/codespaces/access
 */
async function putAccess(call: RestCall, orgLogin: string): Promise<Response> {
  const deps = await depsOf(call, WRITE_METER);
  const { visibility, selected_usernames } = await bodyOf(call.request);
  if (!isVisibility(visibility))
    return unprocessable(
      "visibility must be one of " + VISIBILITIES.join(", "),
    );
  const people =
    visibility === "selected_members" ? usernamesOf(selected_usernames) : [];
  const found = await orgAndPeople(deps, orgLogin, people);
  await TenantClient.setCodespacesAccess(
    deps.tenant,
    { tenantId: found.tenantId },
    {
      visibility,
      chosen: visibility === "selected_members" ? found.ids : undefined,
    },
  );
  return new Response(null, { status: 204 });
}

/**
 * Only while the setting is `selected_members` (422).
 *
 * @route POST /api/v3/orgs/:org/codespaces/access/selected_users
 * @route DELETE /api/v3/orgs/:org/codespaces/access/selected_users
 */
async function changeUsers(
  call: RestCall,
  orgLogin: string,
  act: "add" | "remove",
): Promise<Response> {
  const deps = await depsOf(call, WRITE_METER);
  const { selected_usernames } = await bodyOf(call.request);
  const found = await orgAndPeople(
    deps,
    orgLogin,
    usernamesOf(selected_usernames),
  );
  await TenantClient.changeCodespacesUsers(
    deps.tenant,
    { tenantId: found.tenantId },
    act,
    found.ids,
  );
  return new Response(null, { status: 204 });
}

export { BOUNDS, changeUsers, getAccess, putAccess };
