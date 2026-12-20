// The org-variables aspect's typed client: one function a route, each one call to an organization's keys
// object for Actions. api calls on auth's `codespaces` claim for the organization, and a repository's CI on
// its own `actions-job`.
import type { DomainResponse } from "@githost/lib/domain-fetch";
import { callLevel, type Access } from "../codespaces/codespaces-client.ts";
import type * as Codespaces from "../codespaces/codespaces.ts";
import type * as OrgVariables from "./org-variables.ts";

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

const call = (
  access: Access,
  accountId: number,
  method: Method,
  path: string,
  body?: unknown,
): Promise<DomainResponse> =>
  callLevel(
    access,
    { kind: "account", accountId, actions: true },
    method,
    "/org-variables" + path,
    body,
  );

const at = (name: string): string => "/variables/" + encodeURIComponent(name);
const page = (limit: number, offset: number): string =>
  "?limit=" + String(limit) + "&offset=" + String(offset);

const list = async (
  access: Access,
  org: number,
  limit: number,
  offset: number,
): Promise<OrgVariables.Page> =>
  (
    await call(access, org, "GET", "/variables" + page(limit, offset))
  ).json<OrgVariables.Page>();

const get = async (
  access: Access,
  org: number,
  name: string,
): Promise<OrgVariables.Val> =>
  (await call(access, org, "GET", at(name))).json<OrgVariables.Val>();

async function create(
  access: Access,
  org: number,
  write: OrgVariables.Write,
): Promise<void> {
  await call(access, org, "POST", "/variables", write);
}

async function update(
  access: Access,
  org: number,
  name: string,
  write: OrgVariables.Write,
): Promise<void> {
  await call(access, org, "PATCH", at(name), write);
}

async function remove(
  access: Access,
  org: number,
  name: string,
): Promise<void> {
  await call(access, org, "DELETE", at(name));
}

const selected = async (
  access: Access,
  org: number,
  name: string,
  limit: number,
  offset: number,
): Promise<Codespaces.Selected> =>
  (
    await call(
      access,
      org,
      "GET",
      at(name) + "/repositories" + page(limit, offset),
    )
  ).json<Codespaces.Selected>();

async function setSelected(
  access: Access,
  org: number,
  name: string,
  repoIds: readonly number[],
): Promise<void> {
  await call(access, org, "PUT", at(name) + "/repositories", { repoIds });
}

async function addSelected(
  access: Access,
  org: number,
  name: string,
  repoId: number,
): Promise<void> {
  await call(access, org, "PUT", at(name) + "/repositories/" + String(repoId));
}

async function removeSelected(
  access: Access,
  org: number,
  name: string,
  repoId: number,
): Promise<void> {
  await call(
    access,
    org,
    "DELETE",
    at(name) + "/repositories/" + String(repoId),
  );
}

const forRun = async (
  access: Access,
  org: number,
  query: OrgVariables.RunQuery,
): Promise<OrgVariables.RunAnswer> =>
  (
    await call(access, org, "POST", "/run", query)
  ).json<OrgVariables.RunAnswer>();

export {
  addSelected,
  create,
  forRun,
  get,
  list,
  remove,
  removeSelected,
  selected,
  setSelected,
  update,
};
