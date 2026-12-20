// The record aspect's typed client (backend-client): one function per route in record-routes.ts,
// each one call to `r<repoId>`, on issues-client.ts's callRepo.
import type { DevcontainerStart } from "@githost/lib/devcontainer";
import { queryString as query } from "../client-url.ts";
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type * as Record_ from "./record.ts";

/** `GET /record`: the root's page, or `project`'s. */
async function readRecord(
  access: CollabAccess,
  repoId: number,
  project = "",
): Promise<Record_.Summary> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/record" + query({ project: project === "" ? null : project }),
    )
  ).json<Record_.Summary>();
}

/** `GET /record/transcripts`: how sessions with a goal here keep their transcripts (auth's). */
async function readTranscripts(
  access: CollabAccess,
  repoId: number,
): Promise<Record_.Transcripts> {
  return (
    await callRepo(access, repoId, "GET", "/record/transcripts")
  ).json<Record_.Transcripts>();
}

/**
 * `GET /record/guide`: a role's guide, read for an account auth's queue acts for by id. `owner`: an
 * agent's, null for a person, which the Repo judges the read by.
 */
async function readGuide(
  access: CollabAccess,
  repoId: number,
  role: string,
  owner: number | null,
): Promise<Record_.Guide> {
  const q: Record<string, string> = { role };
  if (owner !== null) q["owner"] = String(owner);
  return (
    await callRepo(access, repoId, "GET", "/record/guide" + query(q))
  ).json<Record_.Guide>();
}

/**
 * `GET /record/devcontainer`: what a codespace's start takes from the repository's devcontainer.json,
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
    await callRepo(access, repoId, "GET", "/record/devcontainer" + query(q))
  ).json<DevcontainerStart | null>();
}

/** `GET /record/guide/check`: whether the starter may read a role's guide, without reading it (auth's). */
async function checkGuide(
  access: CollabAccess,
  repoId: number,
  role: string,
): Promise<void> {
  await callRepo(
    access,
    repoId,
    "GET",
    "/record/guide/check" + query({ role }),
  );
}

/** `GET /record/roles`: the roles a start could name here, as the caller may read them. */
async function listRoles(
  access: CollabAccess,
  repoId: number,
): Promise<Record_.Roles> {
  return (
    await callRepo(access, repoId, "GET", "/record/roles")
  ).json<Record_.Roles>();
}

/** `GET /record/projects`: the projects at and below `under`, a page after `after`. */
async function listProjects(
  access: CollabAccess,
  repoId: number,
  under: string,
  after: string | null,
): Promise<Record_.ProjectList> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/record/projects" + query({ under: under === "" ? null : under, after }),
    )
  ).json<Record_.ProjectList>();
}

/** `POST /record/projects`: a new project's status file, one commit by the caller. Refusals throw. */
async function createProject(
  access: CollabAccess,
  repoId: number,
  req: Record_.NewProject,
): Promise<Record_.ProjectMade> {
  return (
    await callRepo(access, repoId, "POST", "/record/projects", req)
  ).json<Record_.ProjectMade>();
}

export {
  readRecord,
  readTranscripts,
  readGuide,
  readDevcontainer,
  checkGuide,
  listRoles,
  listProjects,
  createProject,
};
