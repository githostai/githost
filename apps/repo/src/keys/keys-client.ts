// The keys Domain's typed client (backend-client): one function a route, each one subrequest. Repo's calls
// take its own `keys` claim for whoever it let in; `use` takes the engine's `key` claim for the agent.
import type * as SavedNames from "../saved-names/saved-names.ts";
import {
  type DomainResponse,
  type DomainStub,
  fetchDomain,
  formatAuthorization,
} from "@githost/lib/domain-fetch";
import type { Older } from "@githost/lib/older";
import { fromHttpErrorResponse, HttpError } from "@githost/lib/http-error";
import * as Keys from "./keys.ts";

interface KeysAccess {
  readonly KeysDomain: { getByName(name: string): DomainStub };
  readonly token: string;
}

async function call(
  access: KeysAccess,
  home: Keys.Home,
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  body?: unknown,
): Promise<DomainResponse> {
  const response = await fetchDomain(
    access.KeysDomain.getByName(Keys.keysName(home)),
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

/** At a transfer: whose the repository is now. Every use given before it ends. */
async function moved(
  access: KeysAccess,
  home: Keys.Home,
  body: Keys.MovedBody,
): Promise<void> {
  await call(access, home, "PUT", "/owner", body);
}

/** As a trusted plan's job starts: what it may use, by the names its workflow uses. */
const startJob = async (
  access: KeysAccess,
  home: Keys.Home,
  jobId: number,
  body: Keys.JobBody,
): Promise<Keys.JobAnswer> =>
  (
    await call(access, home, "PUT", "/jobs/" + String(jobId), body)
  ).json<Keys.JobAnswer>();

/** As the job ends or is stopped: its next use fails. */
async function endJob(
  access: KeysAccess,
  home: Keys.Home,
  jobId: number,
): Promise<void> {
  await call(access, home, "DELETE", "/jobs/" + String(jobId));
}

/** At the repository's or the account's purge: every key and secret, for good. 409 `audit-not-sent`: ask again. */
async function forget(
  access: KeysAccess,
  home: Keys.Home,
  body: Keys.PurgeBody,
): Promise<void> {
  await call(access, home, "DELETE", "/", body);
}

/** `POST /org-removed` (S(auth, org-removed)): the organization goes for good, so these do, once its Tenant says so. */
const goWithOrg = async (
  access: KeysAccess,
  home: Keys.Home,
  told: { readonly org: number; readonly at: number },
): Promise<Keys.OrgRemovedAnswer> =>
  (
    await call(access, home, "POST", "/org-removed", told)
  ).json<Keys.OrgRemovedAnswer>();

const keyPath = (ref: Keys.Ref): string => "/keys/" + String(ref.number);

const list = async (
  access: KeysAccess,
  home: Keys.Home,
): Promise<Keys.Answer> =>
  (await call(access, home, "GET", "/keys")).json<Keys.Answer>();

/** GET /names: what's saved there, by name. */
const names = async (
  access: KeysAccess,
  home: Keys.Home,
): Promise<SavedNames.InKeys> => {
  const names = await (
    await call(access, home, "GET", "/names")
  ).json<Older<SavedNames.InKeys, "changes">>();
  return { ...names, changes: names.changes ?? [] };
};

/** GET /keys/named/:name: the key's number and version, or undefined when none has that name. */
async function named(
  access: KeysAccess,
  home: Keys.Home,
  name: string,
): Promise<Keys.Named | undefined> {
  try {
    return await (
      await call(access, home, "GET", "/keys/named/" + encodeURIComponent(name))
    ).json<Keys.Named>();
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) return undefined;
    throw error;
  }
}

const view = async (
  access: KeysAccess,
  home: Keys.Home,
  ref: Keys.Ref,
): Promise<Keys.View> =>
  (await call(access, home, "GET", keyPath(ref))).json<Keys.View>();

/** POST /asks, for the agent the claim is for. */
const ask = async (
  access: KeysAccess,
  home: Keys.Home,
  body: Keys.AskBody & Keys.Owner,
): Promise<Keys.Asked> =>
  (await call(access, home, "POST", "/asks", body)).json<Keys.Asked>();

/** PUT /asks/:id/told. */
async function told(
  access: KeysAccess,
  home: Keys.Home,
  id: number,
  body: Keys.ToldBody,
): Promise<void> {
  await call(access, home, "PUT", "/asks/" + String(id) + "/told", body);
}

/** GET /asks/:id: one, waiting or over, with the key of its name. */
const askAnswer = async (
  access: KeysAccess,
  home: Keys.Home,
  id: number,
): Promise<Keys.AskAnswer> =>
  (
    await call(access, home, "GET", "/asks/" + String(id))
  ).json<Keys.AskAnswer>();

/** PUT /keys/:number/users/:agentId/there, for the agent the claim is for. */
async function there(
  access: KeysAccess,
  home: Keys.Home,
  ref: Keys.Ref,
  agentId: number,
  notSet: Keys.There["notSet"],
): Promise<void> {
  await call(
    access,
    home,
    "PUT",
    keyPath(ref) + "/users/" + String(agentId) + "/there",
    { notSet },
  );
}

const asks = async (
  access: KeysAccess,
  home: Keys.Home,
): Promise<Keys.AsksAnswer> =>
  (await call(access, home, "GET", "/asks")).json<Keys.AsksAnswer>();

const answer = async (
  access: KeysAccess,
  home: Keys.Home,
  id: number,
  body: Keys.AnswerBody,
): Promise<Keys.View> =>
  (
    await call(access, home, "PUT", "/asks/" + String(id), body)
  ).json<Keys.View>();

async function decline(
  access: KeysAccess,
  home: Keys.Home,
  id: number,
  body: Keys.DeclineBody,
): Promise<void> {
  await call(access, home, "DELETE", "/asks/" + String(id), body);
}

/** DELETE /asks/:id/agent: the agent the claim is for has ended, and its ask with it. */
async function askerGone(
  access: KeysAccess,
  home: Keys.Home,
  id: number,
): Promise<void> {
  await call(access, home, "DELETE", "/asks/" + String(id) + "/agent");
}

/** GET /keys/:number/uses?after=: the record of use, a page. */
const used = async (
  access: KeysAccess,
  home: Keys.Home,
  ref: Keys.Ref,
  after: string | null,
): Promise<Keys.UsedAnswer> =>
  (
    await call(
      access,
      home,
      "GET",
      keyPath(ref) +
        "/uses" +
        (after === null ? "" : "?after=" + encodeURIComponent(after)),
    )
  ).json<Keys.UsedAnswer>();

const save = async (
  access: KeysAccess,
  home: Keys.Home,
  body: Keys.SaveBody,
): Promise<Keys.View> =>
  (await call(access, home, "POST", "/keys", body)).json<Keys.View>();

const change = async (
  access: KeysAccess,
  home: Keys.Home,
  ref: Keys.Ref,
  body: Keys.ChangeBody,
): Promise<Keys.View> =>
  (await call(access, home, "PUT", keyPath(ref), body)).json<Keys.View>();

async function remove(
  access: KeysAccess,
  home: Keys.Home,
  ref: Keys.Ref,
  body: Keys.Write,
): Promise<void> {
  await call(access, home, "DELETE", keyPath(ref), body);
}

const give = async (
  access: KeysAccess,
  home: Keys.Home,
  ref: Keys.Ref,
  agentId: number,
  body: Keys.GiveBody,
): Promise<Keys.View> =>
  (
    await call(
      access,
      home,
      "PUT",
      keyPath(ref) + "/users/" + String(agentId),
      body,
    )
  ).json<Keys.View>();

/** Let the repository's workflows use it. */
const giveWorkflows = async (
  access: KeysAccess,
  home: Keys.Home,
  ref: Keys.Ref,
  body: Keys.WorkflowsBody,
): Promise<Keys.View> =>
  (
    await call(access, home, "PUT", keyPath(ref) + "/workflows", body)
  ).json<Keys.View>();

/** Take it away from the repository's workflows. */
async function takeWorkflows(
  access: KeysAccess,
  home: Keys.Home,
  ref: Keys.Ref,
  body: Keys.Write,
): Promise<void> {
  await call(access, home, "DELETE", keyPath(ref) + "/workflows", body);
}

/** Let the repository's mirror push with it. */
const giveMirror = async (
  access: KeysAccess,
  home: Keys.Home,
  ref: Keys.Ref,
  body: Keys.MirrorBody,
): Promise<Keys.View> =>
  (
    await call(access, home, "PUT", keyPath(ref) + "/mirror", body)
  ).json<Keys.View>();

/** Take it away from the repository's mirror. */
async function takeMirror(
  access: KeysAccess,
  home: Keys.Home,
  ref: Keys.Ref,
  body: Keys.Write,
): Promise<void> {
  await call(access, home, "DELETE", keyPath(ref) + "/mirror", body);
}

/** For Repo's mirror: the key `name` as a stand-in takes it, and who gave it to the mirror; nulls unless given now. */
const mirrorKey = async (
  access: KeysAccess,
  home: Keys.Home,
  name: string,
): Promise<Keys.MirrorKeyAnswer> =>
  (
    await call(access, home, "GET", "/mirror/" + encodeURIComponent(name))
  ).json<Keys.MirrorKeyAnswer>();

async function takeAway(
  access: KeysAccess,
  home: Keys.Home,
  ref: Keys.Ref,
  agentId: number,
  body: Keys.Write,
): Promise<void> {
  await call(
    access,
    home,
    "DELETE",
    keyPath(ref) + "/users/" + String(agentId),
    body,
  );
}

/** Take several uses away at once; one that's gone already is no refusal. */
async function takeUses(
  access: KeysAccess,
  home: Keys.Home,
  body: Keys.TakeBody,
): Promise<void> {
  await call(access, home, "POST", "/keys/take", body);
}

/** What `accountId` saved here and the uses it gave that stand, a page from `after`. */
const by = async (
  access: KeysAccess,
  home: Keys.Home,
  accountId: number,
  after: string | null,
): Promise<Keys.ByAnswer> =>
  (
    await call(
      access,
      home,
      "GET",
      "/by/" +
        String(accountId) +
        (after === null ? "" : "?after=" + encodeURIComponent(after)),
    )
  ).json<Keys.ByAnswer>();

/** Every key `agentId` was given here: for its home, which says who may read it. */
const givenTo = async (
  access: KeysAccess,
  home: Keys.Home,
  agentId: number,
): Promise<readonly Keys.Given[]> =>
  (await call(access, home, "GET", "/agents/" + String(agentId))).json<
    readonly Keys.Given[]
  >();

/** Which of an account's keys were given to which repositories: for its Tenant, which says who may read it. */
const givenRepos = async (
  access: KeysAccess,
  home: Keys.Home,
): Promise<Keys.GivenRepos> =>
  (await call(access, home, "GET", "/given-repos")).json<Keys.GivenRepos>();

/** What the claim's agent may use now. `query`: an account's keys only. */
async function held(
  access: KeysAccess,
  home: Keys.Home,
  query?: Keys.HeldQuery,
): Promise<Keys.HeldAnswer> {
  const params = new URLSearchParams();
  if (query !== undefined) {
    if (query.repoId !== null) params.set("repoId", String(query.repoId));
    if (query.homeId !== null) params.set("homeId", String(query.homeId));
    if (query.among.length > 0) params.set("among", query.among.join(","));
  }
  const asked = params.toString();
  return (
    await call(access, home, "GET", "/held" + (asked === "" ? "" : "?" + asked))
  ).json<Keys.HeldAnswer>();
}

/** PUT /nearer, for the agent the claim is for. */
async function nearer(
  access: KeysAccess,
  home: Keys.Home,
  body: Keys.NearerBody,
): Promise<void> {
  await call(access, home, "PUT", "/nearer", body);
}

/** Let any agent that may write in `repoId`, an organization's own, use its key there. */
const giveRepo = async (
  access: KeysAccess,
  home: Keys.Home,
  ref: Keys.Ref,
  repoId: number,
  body: Keys.GiveRepoBody,
): Promise<Keys.View> =>
  (
    await call(
      access,
      home,
      "PUT",
      keyPath(ref) + "/repositories/" + String(repoId),
      body,
    )
  ).json<Keys.View>();

async function takeRepo(
  access: KeysAccess,
  home: Keys.Home,
  ref: Keys.Ref,
  repoId: number,
  body: Keys.Write,
): Promise<void> {
  await call(
    access,
    home,
    "DELETE",
    keyPath(ref) + "/repositories/" + String(repoId),
    body,
  );
}

/** The claim's agent lets one below it use a key it was given. */
async function pass(
  access: KeysAccess,
  home: Keys.Home,
  ref: Keys.Ref,
  agentId: number,
  body: Keys.PassBody,
): Promise<void> {
  await call(
    access,
    home,
    "PUT",
    keyPath(ref) + "/passed/" + String(agentId),
    body,
  );
}

/** And takes that back. */
async function takeBack(
  access: KeysAccess,
  home: Keys.Home,
  ref: Keys.Ref,
  agentId: number,
  body: Pick<Keys.PassBody, "actor">,
): Promise<void> {
  await call(
    access,
    home,
    "DELETE",
    keyPath(ref) + "/passed/" + String(agentId),
    body,
  );
}

/** Each use as its asker wrote it: the object checks the whole (KeysParse.parseUse). */
const use = async (
  access: KeysAccess,
  home: Keys.Home,
  body: Omit<Keys.UseBody, "uses"> & {
    readonly uses: readonly { readonly key: string }[];
  },
): Promise<Keys.UseAnswer> =>
  (await call(access, home, "POST", "/use", body)).json<Keys.UseAnswer>();

export type { KeysAccess as Access };
export {
  names,
  giveRepo,
  pass,
  takeBack,
  takeRepo,
  by,
  answer,
  ask,
  askAnswer,
  asks,
  there,
  askerGone,
  decline,
  told,
  change,
  endJob,
  forget,
  give,
  giveWorkflows,
  giveMirror,
  givenRepos,
  givenTo,
  goWithOrg,
  held,
  nearer,
  list,
  named,
  mirrorKey,
  moved,
  remove,
  save,
  startJob,
  takeAway,
  takeWorkflows,
  takeMirror,
  takeUses,
  use,
  used,
  view,
};
