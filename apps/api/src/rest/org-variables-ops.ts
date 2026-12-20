// An organization's Actions variables over REST: GitHub's /orgs/:org/actions/variables, as
// `gh variable --org` uses it. Its owners manage them, as its Actions secrets: auth decides, and signs the
// claim the organization's keys object takes (codespaces-secrets-ops.ts).
//
// Subrequests, past the caller's (CALLER_CALLS): the org's id (1), auth's decision (1), the keys object
// (1), to answer or check repositories by id, the directory (1), and to name them, which the caller reads (1).
import * as CodespacesAuth from "@githost/auth/codespaces-client";
import { reads } from "@githost/directory/read";
import { iso } from "@githost/github-shapes/time";
import { HttpError } from "@githost/lib/http-error";
import type * as Codespaces from "@githost/repo/codespaces";
import type * as OrgVariables from "@githost/repo/org-variables";
import * as OrgVariablesClient from "@githost/repo/org-variables-client";
import { checkSelections, type ReadableIds } from "@githost/rest/secrets";
import {
  VISIBILITIES,
  idsOf,
  isId,
  pageOf,
  paged,
  repositoriesPage,
} from "./codespaces-secrets-ops.ts";
import { readableOf } from "./limits.ts";
import { json } from "./rest-http.ts";
import { bodyOf, type RestCall } from "./rest-ops.ts";
import { resolve } from "./runners-ops.ts";

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};
const notAllowed = (): never => {
  throw new HttpError({
    status: 405,
    type: "method-not-allowed",
    message: "Method Not Allowed",
  });
};
const invalid = (message: string): never => {
  throw new HttpError({ status: 422, type: "validation", message });
};
const noContent = (): Response => new Response(null, { status: 204 });

/** A create's or an update's body, in GitHub's names. */
function writeOf(body: Record<string, unknown>): OrgVariables.Write {
  const text = (key: "name" | "value"): string | undefined => {
    const v = body[key];
    return v === undefined || typeof v === "string"
      ? v
      : invalid(key + " must be a string");
  };
  const given = body["visibility"];
  const visibility: Codespaces.Visibility | undefined =
    given === undefined
      ? undefined
      : (VISIBILITIES.find((v) => v === given) ??
        invalid("visibility must be all, private or selected"));
  const ids = body["selected_repository_ids"];
  return {
    name: text("name"),
    value: text("value"),
    visibility,
    selected: ids === undefined ? undefined : idsOf(ids),
  };
}

/**
 * @route GET|POST /api/v3/orgs/:org/actions/variables
 * @route GET|PATCH|DELETE /api/v3/orgs/:org/actions/variables/:name
 * @route GET|PUT /api/v3/orgs/:org/actions/variables/:name/repositories
 * @route PUT|DELETE /api/v3/orgs/:org/actions/variables/:name/repositories/:repository_id
 */
async function orgVariablesRoute(
  call: RestCall,
  org: string,
  rest: readonly string[],
): Promise<Response> {
  const { method } = call.request;
  const [name, sub, repoIdText, ...more] = rest;
  if (more.length > 0 || (sub !== undefined && sub !== "repositories"))
    return notFound();
  const write = method !== "GET";
  const o = await resolve(call, { kind: "org", login: org }, write);
  const claimed = await CodespacesAuth.claim(
    { AccountDomain: call.env.AccountDomain, token: o.seal },
    { accountId: o.accountId },
    { write },
  );
  const keys = { KeysDomain: call.env.KeysDomain, token: claimed.token };
  const directory = reads(call.env.directory);
  const readable: ReadableIds = async (ids) =>
    await readableOf(call, o.caller, { names: [], ids });
  const base =
    new URL(call.url).origin +
    "/api/v3/orgs/" +
    o.login +
    "/actions/variables/";
  const shape = (v: OrgVariables.Val) => ({
    name: v.name,
    value: v.value,
    created_at: iso(v.createdAt),
    updated_at: iso(v.updatedAt),
    visibility: v.visibility,
    ...(v.visibility === "selected"
      ? { selected_repositories_url: base + v.name + "/repositories" }
      : {}),
  });
  if (name === undefined) {
    if (method === "POST") {
      const body = writeOf(await bodyOf(call.request));
      await checkSelections(directory, readable, o, body.selected ?? [], []);
      await OrgVariablesClient.create(keys, o.accountId, body);
      return json({}, 201);
    }
    if (method !== "GET") return notAllowed();
    const p = pageOf(call);
    const r = await OrgVariablesClient.list(
      keys,
      o.accountId,
      p.perPage,
      (p.page - 1) * p.perPage,
    );
    return paged(call, p, r.totalCount, {
      total_count: r.totalCount,
      variables: r.variables.map(shape),
    });
  }
  if (sub === undefined) {
    if (method === "GET")
      return json(shape(await OrgVariablesClient.get(keys, o.accountId, name)));
    if (method === "DELETE") {
      await OrgVariablesClient.remove(keys, o.accountId, name);
      return noContent();
    }
    if (method !== "PATCH") return notAllowed();
    const body = writeOf(await bodyOf(call.request));
    await checkSelections(directory, readable, o, body.selected ?? [], []);
    await OrgVariablesClient.update(keys, o.accountId, name, body);
    return noContent();
  }
  if (repoIdText === undefined) {
    if (method === "GET") {
      const p = pageOf(call);
      return await repositoriesPage(
        call,
        readable,
        p,
        await OrgVariablesClient.selected(
          keys,
          o.accountId,
          name,
          p.perPage,
          (p.page - 1) * p.perPage,
        ),
      );
    }
    if (method !== "PUT") return notAllowed();
    const ids = idsOf((await bodyOf(call.request))["selected_repository_ids"]);
    await checkSelections(directory, readable, o, ids, []);
    await OrgVariablesClient.setSelected(keys, o.accountId, name, ids);
    return noContent();
  }
  const repoId = Number(repoIdText);
  if (!isId(repoId)) return notFound();
  if (method === "PUT") {
    await checkSelections(directory, readable, o, [repoId], []);
    await OrgVariablesClient.addSelected(keys, o.accountId, name, repoId);
    return noContent();
  }
  if (method !== "DELETE") return notAllowed();
  await OrgVariablesClient.removeSelected(keys, o.accountId, name, repoId);
  return noContent();
}

export { orgVariablesRoute };
