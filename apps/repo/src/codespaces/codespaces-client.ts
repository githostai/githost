// The codespaces aspect's typed client (backend-client): one function a route, each one call to the keys
// object of a level. Repo calls a repository's on its own `codespaces` claim; api calls an account's on
// auth's `codespaces` claim for that account, and a start's read on its own `codespaces-start`.
import {
  type DomainResponse,
  type DomainStub,
  fetchDomain,
  formatAuthorization,
} from "@githost/lib/domain-fetch";
import { fromHttpErrorResponse } from "@githost/lib/http-error";
import * as Codespaces from "./codespaces.ts";

interface Access {
  readonly KeysDomain: { getByName(name: string): DomainStub };
  readonly token: string;
}

const call = (
  access: Access,
  scope: Codespaces.Scope,
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  body?: unknown,
): Promise<DomainResponse> =>
  callLevel(access, scope, method, "/codespaces" + path, body);

/** One call to a level's keys object, whichever aspect's: `path` whole. */
async function callLevel(
  access: Access,
  scope: Codespaces.Scope,
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
): Promise<DomainResponse> {
  const response = await fetchDomain(
    access.KeysDomain.getByName(Codespaces.scopeName(scope)),
    "https://keys.local" + path,
    {
      method,
      headers: {
        ...formatAuthorization(access.token),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
  );
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return response;
}

const secretPath = (name: string): string =>
  "/secrets/" + encodeURIComponent(name);
const page = (limit: number, offset: number): string =>
  "?limit=" + String(limit) + "&offset=" + String(offset);

const publicKey = async (
  access: Access,
  scope: Codespaces.Scope,
): Promise<Codespaces.PublicKey> =>
  (
    await call(access, scope, "GET", "/public-key")
  ).json<Codespaces.PublicKey>();

const list = async (
  access: Access,
  scope: Codespaces.Scope,
  limit: number,
  offset: number,
): Promise<Codespaces.Secrets> =>
  (
    await call(access, scope, "GET", "/secrets" + page(limit, offset))
  ).json<Codespaces.Secrets>();

const get = async (
  access: Access,
  scope: Codespaces.Scope,
  name: string,
): Promise<Codespaces.SecretVal> =>
  (
    await call(access, scope, "GET", secretPath(name))
  ).json<Codespaces.SecretVal>();

const put = async (
  access: Access,
  scope: Codespaces.Scope,
  name: string,
  body: Codespaces.PutBody,
  write: Codespaces.Write,
): Promise<Codespaces.PutAnswer> =>
  (
    await call(access, scope, "PUT", secretPath(name), { ...body, ...write })
  ).json<Codespaces.PutAnswer>();

async function remove(
  access: Access,
  scope: Codespaces.Scope,
  name: string,
  write: Codespaces.Write,
): Promise<void> {
  await call(access, scope, "DELETE", secretPath(name), write);
}

const selected = async (
  access: Access,
  scope: Codespaces.Scope,
  name: string,
  limit: number,
  offset: number,
): Promise<Codespaces.Selected> =>
  (
    await call(
      access,
      scope,
      "GET",
      secretPath(name) + "/repositories" + page(limit, offset),
    )
  ).json<Codespaces.Selected>();

async function setSelected(
  access: Access,
  scope: Codespaces.Scope,
  name: string,
  repoIds: readonly number[],
  write: Codespaces.Write,
): Promise<void> {
  await call(access, scope, "PUT", secretPath(name) + "/repositories", {
    ...write,
    repoIds,
  });
}

async function addSelected(
  access: Access,
  scope: Codespaces.Scope,
  name: string,
  repoId: number,
  write: Codespaces.Write,
): Promise<void> {
  await call(
    access,
    scope,
    "PUT",
    secretPath(name) + "/repositories/" + String(repoId),
    write,
  );
}

async function removeSelected(
  access: Access,
  scope: Codespaces.Scope,
  name: string,
  repoId: number,
  write: Codespaces.Write,
): Promise<void> {
  await call(
    access,
    scope,
    "DELETE",
    secretPath(name) + "/repositories/" + String(repoId),
    write,
  );
}

/** A start's read at one level: what applies in the query's repository. */
const forStart = async (
  access: Access,
  scope: Codespaces.Scope,
  query: Codespaces.StartQuery,
): Promise<Codespaces.StartAnswer> =>
  (
    await call(access, scope, "POST", "/start", query)
  ).json<Codespaces.StartAnswer>();

/** The key door's per-use ask of a held-back secret, at the level it's kept: api's `codespaces-start` claim. */
const useFor = async (
  access: Access,
  scope: Codespaces.Scope,
  query: Codespaces.UseQuery,
): Promise<Codespaces.UseAnswer> =>
  (
    await call(access, scope, "POST", "/use", query)
  ).json<Codespaces.UseAnswer>();

/**
 * The secrets at an account's level that `agentId` uses (access-set: an agent page's sentence, and "never more
 * than it has" as an agent makes one). 1 subrequest; ≤ 101 rows read, none written.
 */
const forAgent = async (
  access: Access,
  scope: Codespaces.Scope,
  agentId: number,
): Promise<Codespaces.AgentSecrets> =>
  (
    await call(access, scope, "GET", "/agents/" + String(agentId))
  ).json<Codespaces.AgentSecrets>();

/**
 * Give an agent being made each named secret of its person's, on auth's `codespaces-user` claim for that person.
 * `makerId`: the agent making it, which gives only what it uses; null for the person. One call for the list.
 */
async function selectAgent(
  access: Access,
  scope: Codespaces.Scope,
  agentId: number,
  names: readonly string[],
  makerId: number | null,
  write: Codespaces.Write,
): Promise<void> {
  await call(access, scope, "POST", "/agents/" + String(agentId) + "/select", {
    ...write,
    names,
    makerId,
  });
}

const selectedAgents = async (
  access: Access,
  scope: Codespaces.Scope,
  name: string,
  limit: number,
  offset: number,
): Promise<Codespaces.SelectedAgents> =>
  (
    await call(
      access,
      scope,
      "GET",
      secretPath(name) + "/agents" + page(limit, offset),
    )
  ).json<Codespaces.SelectedAgents>();

async function setSelectedAgents(
  access: Access,
  scope: Codespaces.Scope,
  name: string,
  agentIds: readonly number[],
  write: Codespaces.Write,
): Promise<void> {
  await call(access, scope, "PUT", secretPath(name) + "/agents", {
    ...write,
    agentIds,
  });
}

async function addSelectedAgent(
  access: Access,
  scope: Codespaces.Scope,
  name: string,
  agentId: number,
  write: Codespaces.Write,
): Promise<void> {
  await call(
    access,
    scope,
    "PUT",
    secretPath(name) + "/agents/" + String(agentId),
    write,
  );
}

async function removeSelectedAgent(
  access: Access,
  scope: Codespaces.Scope,
  name: string,
  agentId: number,
  write: Codespaces.Write,
): Promise<void> {
  await call(
    access,
    scope,
    "DELETE",
    secretPath(name) + "/agents/" + String(agentId),
    write,
  );
}

export type { Access };
/** A page of a repository's secrets for its export, on Repo's `keys-export` claim: each box still sealed. */
const exportSecrets = async (
  access: Access,
  scope: Codespaces.Scope,
  after: string | null,
): Promise<Codespaces.ExportedSecrets<number>> =>
  (
    await call(
      access,
      scope,
      "GET",
      "/export" +
        (after === null || after === ""
          ? ""
          : "?after=" + encodeURIComponent(after)),
    )
  ).json<Codespaces.ExportedSecrets<number>>();

/**
 * A page of an export's secrets into this repository, on Repo's `keys-restore` claim. The rows are as the backup
 * had them but for their accounts, found here: the keys object reads each with care.
 */
const restoreSecrets = async (
  access: Access,
  scope: Codespaces.Scope,
  body: {
    readonly source: number;
    readonly secrets: readonly Readonly<Record<string, unknown>>[];
  } & Codespaces.Write,
): Promise<Codespaces.RestoredSecrets> =>
  (
    await call(access, scope, "POST", "/restore", body)
  ).json<Codespaces.RestoredSecrets>();

export {
  callLevel,
  exportSecrets,
  restoreSecrets,
  addSelected,
  addSelectedAgent,
  forAgent,
  removeSelectedAgent,
  selectAgent,
  selectedAgents,
  setSelectedAgents,
  useFor,
  forStart,
  get,
  list,
  publicKey,
  put,
  remove,
  removeSelected,
  selected,
  setSelected,
};
