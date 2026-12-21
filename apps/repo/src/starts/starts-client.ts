// The starts aspect's typed client (backend-client): one function per route in starts-routes.ts,
// each one call to `r<repoId>`, on issues-client.ts's callRepo.
import type { DevcontainerStart } from "@githost/lib/devcontainer";
import { queryString as query } from "../client-url.ts";
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type * as Starts from "./starts.ts";

/** `GET /starts/transcripts`: how sessions with a goal here keep their transcripts (auth's). */
async function readTranscripts(
  access: CollabAccess,
  repoId: number,
): Promise<Starts.Transcripts> {
  return (
    await callRepo(access, repoId, "GET", "/starts/transcripts")
  ).json<Starts.Transcripts>();
}

/**
 * `GET /starts/guide`: a role's guide, read for an account auth's queue acts for by id. `owner`: an
 * agent's, null for a person, which the Repo judges the read by.
 */
async function readGuide(
  access: CollabAccess,
  repoId: number,
  role: string,
  owner: number | null,
): Promise<Starts.Guide> {
  const q: Record<string, string> = { role };
  if (owner !== null) q["owner"] = String(owner);
  return (
    await callRepo(access, repoId, "GET", "/starts/guide" + query(q))
  ).json<Starts.Guide>();
}

/**
 * `GET /starts/devcontainer`: what a codespace's start takes from the repository's devcontainer.json,
 * or null (auth's, acting for the starter as a guide's read does). `agent` is the one that starts.
 */
async function readDevcontainer(
  access: CollabAccess,
  repoId: number,
  path: string | null,
  owner: number | null,
  agent: { readonly accountId: number; readonly ownerId: number },
): Promise<DevcontainerStart | null> {
  const q: Record<string, string> = {
    agent: String(agent.accountId),
    agentOwner: String(agent.ownerId),
  };
  if (path !== null) q["path"] = path;
  if (owner !== null) q["owner"] = String(owner);
  return (
    await callRepo(access, repoId, "GET", "/starts/devcontainer" + query(q))
  ).json<DevcontainerStart | null>();
}

/** `GET /starts/setup`: the setup at a commit, or null, as whoever's seal this is may read it. */
async function readSetup(
  access: CollabAccess,
  repoId: number,
  of: { readonly commit: string; readonly path: string | null },
): Promise<DevcontainerStart | null> {
  const q: Record<string, string> = { commit: of.commit };
  if (of.path !== null) q["path"] = of.path;
  return (
    await callRepo(access, repoId, "GET", "/starts/setup" + query(q))
  ).json<DevcontainerStart | null>();
}

/** `GET /starts/guide/check`: whether the starter may read a role's guide, without reading it (auth's). */
async function checkGuide(
  access: CollabAccess,
  repoId: number,
  role: string,
): Promise<void> {
  await callRepo(
    access,
    repoId,
    "GET",
    "/starts/guide/check" + query({ role }),
  );
}

/** `GET /starts/roles`: the roles a start could name here (the web's start form, on the viewer's seal). */
async function listRoles(
  access: CollabAccess,
  repoId: number,
): Promise<Starts.Roles> {
  return (
    await callRepo(access, repoId, "GET", "/starts/roles")
  ).json<Starts.Roles>();
}

export {
  readTranscripts,
  readGuide,
  readDevcontainer,
  readSetup,
  checkGuide,
  listRoles,
};
