// Typed calls to the codespace aspect, at a person's object as that person.
import type { Response as WorkersResponse } from "@cloudflare/workers-types";
import type {
  RunnerCodespaceHeldMessage,
  RunnerCodespaceUnsavedMessage,
  RunnerCodespaceMessage,
} from "@githost/lib/inbound";
import type { Older } from "@githost/lib/older";
import type * as Account from "../account/account.ts";
import { objectName as accountObjectName } from "../account/account.ts";
import * as Client from "../client.ts";
import * as Credential from "../credential/credential.ts";
import type * as Runner from "../runner/runner.ts";
import type * as Session from "../session/session.ts";
import * as Codespace from "./codespace.ts";

/** A codespace as deploy 58 answers it: nothing said of files too large to save. */
type OlderVal = Omit<Codespace.Val, "save"> & {
  readonly save: Older<Codespace.Save, "left"> | null;
};

/**
 * `c` whole: for a few minutes after a deploy an object still on the version before this answers without
 * `unsaved`, or its save's `left`, and has nothing to say of it.
 */
function whole<T extends OlderVal>(
  c: T,
): Omit<T, "save"> & Pick<Codespace.Val, "save" | "unsaved"> {
  const {
    unsaved,
  }: { readonly unsaved?: Codespace.Val["unsaved"] | undefined } = c;
  const { save } = c;
  return {
    ...c,
    unsaved: unsaved ?? null,
    save: save === null ? null : { ...save, left: save.left ?? null },
  };
}

/** `GET /codespaces`: a page of the person's own, last used first, with counts of all of them. */
async function listCodespaces(
  access: Client.AccountAccess,
  person: Account.Ref,
  query: Codespace.Query,
): Promise<Codespace.Page> {
  const params = new URLSearchParams({ limit: String(query.limit) });
  if (query.repoId !== null) params.set("repo", String(query.repoId));
  if (query.waiting) params.set("waiting", "1");
  if (query.after !== null)
    params.set("after", Codespace.cursorOf(query.after));
  const response = await Client.callAccount(
    access,
    person,
    "GET",
    "/codespaces?" + params.toString(),
    null,
  );
  const page = await response.json<
    Omit<Codespace.Page, "codespaces"> & {
      readonly codespaces: readonly OlderVal[];
    }
  >();
  return { ...page, codespaces: page.codespaces.map((c) => whole(c)) };
}

/** `GET /codespaces/use`: whether the person may make one on a repository now, and who decided if not. */
async function mayUseCodespaces(
  access: Client.AccountAccess,
  person: Account.Ref,
  repoId: number,
): Promise<Codespace.Use> {
  const response = await Client.callAccount(
    access,
    person,
    "GET",
    "/codespaces/use?repo=" + String(repoId),
    null,
  );
  return response.json<Codespace.Use>();
}

/**
 * `GET` or `PUT /codespaces/:name/machine/:op`: its person in their
 * codespace's machine, the query carried and the answer returned as it is, a refusal included; a shell's
 * WebSocket (101) and a PUT's body (a file, a draft, a commit) pass through untouched. `session`: the browser's
 * own session token, sent as its hash: what it opens ends with that browser's sign-in. One subrequest.
 */
async function machine(
  access: {
    readonly AccountDomain: {
      getByName(name: string): {
        fetch(input: string, init?: RequestInit): Promise<Response>;
      };
    };
    readonly token: string;
  },
  person: Account.Ref,
  name: string,
  op: string,
  request: Request,
  session: string | null,
): Promise<Response> {
  const url = new URL(request.url);
  const headers = new Headers({ authorization: "Bearer " + access.token });
  for (const header of [
    "upgrade",
    "sec-websocket-protocol",
    "content-type",
    "content-length",
    "content-digest",
    "if-none-match",
    "if-match",
    "x-githost-find",
  ]) {
    const value = request.headers.get(header);
    if (value !== null) headers.set(header, value);
  }
  if (session !== null)
    headers.set(Credential.SESSION_HEADER, await Credential.hash(session));
  const put = request.method === "PUT";
  return await access.AccountDomain.getByName(accountObjectName(person)).fetch(
    "https://account.local/codespaces/" +
      encodeURIComponent(name) +
      "/machine/" +
      encodeURIComponent(op) +
      url.search,
    {
      method: put ? "PUT" : "GET",
      headers,
      ...(put ? { body: request.body } : {}),
    },
  );
}

/** `GET /codespaces/:name`: one of the person's own; 404 for any other. */
async function getCodespace(
  access: Client.AccountAccess,
  person: Account.Ref,
  name: string,
): Promise<Codespace.Val> {
  const response = await Client.callAccount(
    access,
    person,
    "GET",
    "/codespaces/" + encodeURIComponent(name),
    null,
  );
  return whole(await response.json<OlderVal>());
}

/** `GET /codespaces/:name?internal=1`: one, with its tunnel tokens for gh's `connection`. One subrequest. */
async function getWithTunnel(
  access: Client.AccountAccess,
  person: Account.Ref,
  name: string,
): Promise<Codespace.Val & { readonly tunnel: Session.CodespaceTunnel }> {
  const response = await Client.callAccount(
    access,
    person,
    "GET",
    "/codespaces/" + encodeURIComponent(name) + "?internal=1",
    null,
  );
  return whole(
    await response.json<
      OlderVal & { readonly tunnel: Session.CodespaceTunnel }
    >(),
  );
}

/**
 * `POST /codespaces/tunnel`: a Dev Tunnels management call on the codespace `name`, on api's claim for no
 * one, its `ports` tunnel token the only credential; with `ports`, what listens in its machine. One subrequest.
 */
async function tunnel(
  access: Client.AccountAccess,
  person: Account.Ref,
  name: string,
  token: string,
  ports: boolean,
): Promise<{
  readonly by: number;
  readonly ports: readonly Session.OpenPort[] | null;
}> {
  const response = await Client.callAccount(
    access,
    person,
    "POST",
    "/codespaces/tunnel",
    { json: { name, token, ports } },
  );
  return response.json<{
    readonly by: number;
    readonly ports: readonly Session.OpenPort[] | null;
  }>();
}

/**
 * `GET /codespaces/relay?name=`: gh's relay WebSocket into the codespace `name`, on web's claim for no one,
 * its `connect` tunnel token the only credential. One subrequest.
 */
async function relay(
  access: {
    readonly AccountDomain: {
      getByName(name: string): {
        fetch(input: string, init?: RequestInit): Promise<Response>;
      };
    };
    readonly token: string;
  },
  person: Account.Ref,
  name: string,
  token: string,
): Promise<Response> {
  return await access.AccountDomain.getByName(accountObjectName(person)).fetch(
    "https://account.local/codespaces/relay?name=" + encodeURIComponent(name),
    {
      method: "GET",
      headers: {
        authorization: "Bearer " + access.token,
        upgrade: "websocket",
        "x-githost-tunnel": token,
      },
    },
  );
}

/** `POST /codespaces`: the ones made, in order; the same `key` again answers those. */
async function makeCodespaces(
  access: Client.AccountAccess,
  person: Account.Ref,
  body: Codespace.Make,
): Promise<readonly Codespace.Val[]> {
  const response = await Client.callAccount(
    access,
    person,
    "POST",
    "/codespaces",
    { json: body },
  );
  return (await response.json<readonly OlderVal[]>()).map((c) => whole(c));
}

/** `PATCH /codespaces/:name`; 409 `deletes-now` unless `evenIfDue`. */
async function changeCodespace(
  access: Client.AccountAccess,
  person: Account.Ref,
  name: string,
  body: Codespace.Change,
): Promise<Codespace.Val> {
  const response = await Client.callAccount(
    access,
    person,
    "PATCH",
    "/codespaces/" + encodeURIComponent(name),
    { json: body },
  );
  return whole(await response.json<OlderVal>());
}

/**
 * `POST /codespaces/start`, `/stop` or `/delete`, up to Codespace.MAX_AT_ONCE by name: a result each. `evenIfLocked`:
 * its person was shown that it's locked, and said to start it.
 */
async function actOnCodespaces(
  access: Client.AccountAccess,
  person: Account.Ref,
  act: "start" | "stop" | "delete",
  names: readonly string[],
  evenIfLocked = false,
): Promise<readonly Codespace.Acted[]> {
  const response = await Client.callAccount(
    access,
    person,
    "POST",
    "/codespaces/" + act,
    { json: evenIfLocked ? { names, evenIfLocked } : { names } },
  );
  return response.json<readonly Codespace.Acted[]>();
}

/**
 * `POST /codespaces/start` of locked ones, up to Codespace.MAX_AT_ONCE by name, once its person was shown that they
 * are and said to start them: each is as it was before, up only if it was, with their agents let in only if they were.
 */
async function startLockedCodespaces(
  access: Client.AccountAccess,
  person: Account.Ref,
  names: readonly string[],
): Promise<readonly Codespace.Acted[]> {
  const response = await Client.callAccount(
    access,
    person,
    "POST",
    "/codespaces/start",
    { json: { names, evenIfLocked: true, asBefore: true } },
  );
  return response.json<readonly Codespace.Acted[]>();
}

/**
 * `POST /codespaces/start`, letting what its person's Stop held in each go on. `act`'s "start" only brings them
 * up, so a page that opens one starts no agent.
 */
async function letCodespacesGo(
  access: Client.AccountAccess,
  person: Account.Ref,
  names: readonly string[],
): Promise<readonly Codespace.Acted[]> {
  const response = await Client.callAccount(
    access,
    person,
    "POST",
    "/codespaces/start",
    { json: { names, letGo: true } },
  );
  return response.json<readonly Codespace.Acted[]>();
}

/** `POST /codespaces/standing`: whether the person's agents may work in each. `letGo`: what their Stop held goes on too. */
async function standCodespaces(
  access: Client.AccountAccess,
  person: Account.Ref,
  names: readonly string[],
  on: boolean,
  letGo = false,
): Promise<readonly Codespace.Acted[]> {
  const response = await Client.callAccount(
    access,
    person,
    "POST",
    "/codespaces/standing",
    { json: { names, on, letGo } },
  );
  return response.json<readonly Codespace.Acted[]>();
}

/** `POST /codespaces/told` (S(auth, runner-queue/moved), for the person): one changed. */
async function toldOfCodespace(
  access: Client.AccountAccess,
  person: Account.Ref,
  message:
    | RunnerCodespaceMessage
    | RunnerCodespaceHeldMessage
    | RunnerCodespaceUnsavedMessage,
): Promise<void> {
  await Client.callAccount(access, person, "POST", "/codespaces/told", {
    json: message,
  });
}

/** `POST /codespaces/credential`, on its runner's seal: what its terminal uses, or why there's none. */
async function codespaceCredential(
  access: Client.AccountAccess,
  person: Account.Ref,
): Promise<Codespace.Credential> {
  const response = await Client.callAccount(
    access,
    person,
    "POST",
    "/codespaces/credential",
    null,
  );
  return response.json<Codespace.Credential>();
}

/** `POST /codespaces/keep/:id`, on its runner's seal: its githostd's answer to keep `id`. */
async function codespaceKept(
  access: Client.AccountAccess,
  person: Account.Ref,
  id: string,
  answer: Codespace.KeepAnswer | Codespace.LastAnswer,
): Promise<void> {
  await Client.callAccount(
    access,
    person,
    "POST",
    "/codespaces/keep/" + encodeURIComponent(id),
    { json: answer },
  );
}

/** `GET /codespaces/downloads`: what this person's deleted codespaces had that was never pushed. */
async function listDownloads(
  access: Client.AccountAccess,
  person: Account.Ref,
): Promise<readonly Codespace.DownloadSeen[]> {
  const response = await Client.callAccount(
    access,
    person,
    "GET",
    "/codespaces/downloads",
    null,
  );
  return response.json<readonly Codespace.DownloadSeen[]>();
}

/** `GET /codespaces/downloads/:id`: its bytes, as they come. */
async function openDownload(
  access: Client.AccountStreamAccess,
  person: Account.Ref,
  id: number,
): Promise<WorkersResponse> {
  return await Client.callAccountStream(
    access,
    person,
    "/codespaces/downloads/" + String(id),
  );
}

/** `DELETE /codespaces/downloads/:id`: gone for good. */
async function removeDownload(
  access: Client.AccountAccess,
  person: Account.Ref,
  id: number,
): Promise<void> {
  await Client.callAccount(
    access,
    person,
    "DELETE",
    "/codespaces/downloads/" + String(id),
    null,
  );
}

/** `POST /codespaces/machine`: the engine's claim (`access.token`) for the person's codespace to runner claims. */
async function verifyMachine(
  access: Client.AccountAccess,
  person: Account.Ref,
  codespace: string,
): Promise<Runner.Verified> {
  const response = await Client.callAccount(
    access,
    person,
    "POST",
    "/codespaces/machine",
    { json: { codespace } },
  );
  return response.json<Runner.Verified>();
}

/** `POST /codespaces/start-secrets`, on the engine's claim: whose secrets its start gets; null: none. */
async function startSecretsOf(
  access: Client.AccountAccess,
  person: Account.Ref,
  codespace: string,
): Promise<Codespace.StartSecrets> {
  const response = await Client.callAccount(
    access,
    person,
    "POST",
    "/codespaces/start-secrets",
    { json: { codespace } },
  );
  const { start } = await response.json<{ start: Codespace.StartSecrets }>();
  return start;
}

/** `POST /codespaces/agent-secrets`, on the engine's claim: what one agent's session there gets secrets by; null: none. */
async function agentSecretsOf(
  access: Client.AccountAccess,
  person: Account.Ref,
  codespace: string,
  of: { readonly agentId: number; readonly session: string },
): Promise<Codespace.AgentSecrets> {
  const response = await Client.callAccount(
    access,
    person,
    "POST",
    "/codespaces/agent-secrets",
    { json: { codespace, ...of } },
  );
  const { start } = await response.json<{
    start: Older<NonNullable<Codespace.AgentSecrets>, "worksFor"> | null;
  }>();
  if (start === null) return null;
  // As Session's getStartOf fills it in.
  const { worksFor = start.repo } = start;
  return { ...start, worksFor };
}

/** `POST /codespaces/org-secrets`, on the engine's claim: keep that it's given these; whether they may be. */
async function giveOrgSecrets(
  access: Client.AccountAccess,
  person: Account.Ref,
  codespace: string,
  names: readonly string[],
): Promise<boolean> {
  const response = await Client.callAccount(
    access,
    person,
    "POST",
    "/codespaces/org-secrets",
    { json: { codespace, names } },
  );
  return (await response.json<{ readonly given: boolean }>()).given;
}

/** `POST /codespaces/owner-stop` (S(repo, codespace-stop/…), `access.token`): the one its claim names. */
async function ownerStop(
  access: Client.AccountAccess,
  person: Account.Ref,
): Promise<Codespace.Stopped> {
  const response = await Client.callAccount(
    access,
    person,
    "POST",
    "/codespaces/owner-stop",
    null,
  );
  return response.json<Codespace.Stopped>();
}

/** `POST /codespaces/opened`: what the codespace whose runner's seal this is was opened on. */
async function openedOn(
  access: Client.AccountAccess,
  person: Account.Ref,
): Promise<Codespace.Opened> {
  const response = await Client.callAccount(
    access,
    person,
    "POST",
    "/codespaces/opened",
    null,
  );
  return response.json<Codespace.Opened>();
}

/** `POST /codespaces/:id/look` (S(auth, codespace-look), for the person): ask again whether they may use it. */
async function lookAgain(
  access: Client.AccountAccess,
  person: Account.Ref,
  id: string,
): Promise<void> {
  await Client.callAccount(
    access,
    person,
    "POST",
    "/codespaces/" + encodeURIComponent(id) + "/look",
    null,
  );
}

/**
 * `GET /codespaces/held/:id` (S(auth, codespace-held), acting for the agent): which of the person's
 * codespaces the agent's start waits in, and why; 404 when `id` isn't one of theirs.
 */
async function heldIn(
  access: Client.AccountAccess,
  person: Account.Ref,
  id: string,
): Promise<Codespace.Held> {
  const response = await Client.callAccount(
    access,
    person,
    "GET",
    "/codespaces/held/" + encodeURIComponent(id),
    null,
  );
  return response.json<Codespace.Held>();
}

/**
 * `POST /codespaces/save` (S(auth, retired-work), acting for the retired agent): what saves its work from the
 * person's codespace `codespace`; 404 when that isn't theirs, or nothing opens it now.
 */
async function saveCredential(
  access: Client.AccountAccess,
  person: Account.Ref,
  body: { readonly codespace: string; readonly agent: string },
): Promise<Codespace.SaveCredential> {
  const response = await Client.callAccount(
    access,
    person,
    "POST",
    "/codespaces/save",
    { json: body },
  );
  return response.json<Codespace.SaveCredential>();
}

export {
  saveCredential,
  actOnCodespaces as act,
  changeCodespace as change,
  codespaceCredential as credential,
  codespaceKept as kept,
  listDownloads,
  openDownload,
  removeDownload,
  getCodespace as get,
  getWithTunnel,
  heldIn,
  listCodespaces as list,
  machine,
  lookAgain as look,
  makeCodespaces as make,
  mayUseCodespaces as mayUse,
  ownerStop,
  openedOn as opened,
  agentSecretsOf as agentSecrets,
  startSecretsOf as startSecrets,
  giveOrgSecrets,
  relay,
  letCodespacesGo as letGo,
  startLockedCodespaces as startLocked,
  standCodespaces as stand,
  toldOfCodespace as told,
  tunnel,
  verifyMachine,
};
