// The record aspect's typed client (backend-client): one function per route in record-routes.ts,
// each one call to `r<repoId>`, on issues-client.ts's callRepo.
import type { DevcontainerStart } from "@githost/lib/devcontainer";
import { queryString as query } from "../client-url.ts";
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type * as Issues from "../issues/issues.ts";
import type * as ViewsFile from "./record-views-file.ts";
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

/** `GET /record/file?path=`. */
async function readRecordFile(
  access: CollabAccess,
  repoId: number,
  path: string,
): Promise<Record_.Conversation> {
  return (
    await callRepo(access, repoId, "GET", "/record/file" + query({ path }))
  ).json<Record_.Conversation>();
}

/** A comment's reach as the wire carries it: account id to "now" or "send". */
type WireReach = { readonly [accountId: string]: Issues.ReachChoice };

/** `POST /record/issues`: state, parent, assignees and labels optional. */
async function openIssueFile(
  access: CollabAccess,
  repoId: number,
  input: Pick<Record_.NewIssue, "project" | "title"> &
    Partial<Omit<Record_.NewIssue, "project" | "title">>,
): Promise<Record_.Written> {
  return (
    await callRepo(access, repoId, "POST", "/record/issues", input)
  ).json<Record_.Written>();
}

/** `POST /record/issues` with `issues` (≤ ISSUES_BATCH): the issue files, in `project`, in one commit. */
async function openIssueFiles(
  access: CollabAccess,
  repoId: number,
  project: string,
  issues: readonly (Pick<Record_.NewIssue, "title"> &
    Partial<Omit<Record_.NewIssue, "project" | "title">>)[],
): Promise<Record_.IssuesWritten> {
  return (
    await callRepo(access, repoId, "POST", "/record/issues", {
      project,
      issues,
    })
  ).json<Record_.IssuesWritten>();
}

/** `POST /record/comments`: `mentions` the accounts its text names, `reach` how they hear it. */
async function commentOnFile(
  access: CollabAccess,
  repoId: number,
  input: {
    readonly issue: string;
    readonly body: string;
    readonly mentions?: readonly number[];
    readonly reach?: WireReach;
  },
): Promise<Record_.Written> {
  return (
    await callRepo(access, repoId, "POST", "/record/comments", input)
  ).json<Record_.Written>();
}

/** `POST /record/promote`: a checklist item made a child issue; `base` the blob read; `title` defaults to the item. */
async function promoteItem(
  access: CollabAccess,
  repoId: number,
  input: {
    readonly path: string;
    readonly base: string;
    readonly item: string;
    readonly title?: string;
    readonly body?: string;
  },
): Promise<Record_.Written> {
  return (
    await callRepo(access, repoId, "POST", "/record/promote", input)
  ).json<Record_.Written>();
}

/** `PATCH /record/file`: `base` the blob read; null removes a key. */
async function editIssueFile(
  access: CollabAccess,
  repoId: number,
  input: Record_.IssueEdit,
): Promise<Record_.Written> {
  return (
    await callRepo(access, repoId, "PATCH", "/record/file", input)
  ).json<Record_.Written>();
}

/** `DELETE /record/file`: a comment file, `base` the blob read. */
async function deleteCommentFile(
  access: CollabAccess,
  repoId: number,
  path: string,
  base: string,
): Promise<Record_.Written> {
  return (
    await callRepo(
      access,
      repoId,
      "DELETE",
      "/record/file" + query({ path, base }),
    )
  ).json<Record_.Written>();
}

export type { WireReach };
export {
  checkGuide,
  readRecord,
  readTranscripts,
  readDevcontainer,
  readGuide,
  listProjects,
  createProject,
  readRecordFile,
  openIssueFile,
  openIssueFiles,
  commentOnFile,
  editIssueFile,
  promoteItem,
  deleteCommentFile,
};
