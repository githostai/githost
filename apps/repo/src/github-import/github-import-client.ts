// Repo's `/github-import` as a front calls it (backend-client): one call each to the repository's object with
// the caller's seal. Repo decides who may.
import { fetchDomain, formatAuthorization } from "@githost/lib/domain-fetch";
import { fromHttpErrorResponse } from "@githost/lib/http-error";
import type { RepoServiceAccess } from "../repo/repo-service-client.ts";
import type * as GithubLook from "./github-look.ts";
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type * as GithubCode from "./github-code.ts";
import type * as GithubImport from "./github-import.ts";

const view = async (
  access: CollabAccess,
  repoId: number,
): Promise<GithubImport.View | null> =>
  (
    await callRepo(access, repoId, "GET", "/github-import")
  ).json<GithubImport.View | null>();

const start = async (
  access: CollabAccess,
  repoId: number,
  body: GithubImport.Start,
): Promise<GithubImport.View> =>
  (
    await callRepo(access, repoId, "POST", "/github-import", body)
  ).json<GithubImport.View>();

const stop = async (
  access: CollabAccess,
  repoId: number,
): Promise<GithubImport.View> =>
  (
    await callRepo(access, repoId, "DELETE", "/github-import")
  ).json<GithubImport.View>();

/** Whether the engine's fetch `jobId` may ask GitHub now: its door's question, on its own claim. */
const door = async (
  access: CollabAccess,
  repoId: number,
  jobId: string,
): Promise<GithubCode.Door> =>
  (
    await callRepo(access, repoId, "POST", "/github-import/door", { jobId })
  ).json<GithubCode.Door>();

/** What GitHub shows of a project before there's a repository for it here: RepoService's, one call. */
async function look(
  access: RepoServiceAccess,
  body: GithubImport.Start,
): Promise<GithubLook.Look> {
  const response = await fetchDomain(
    access.RepoService,
    "https://repo/github-look",
    {
      method: "POST",
      headers: {
        ...formatAuthorization(access.token),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    },
  );
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return await response.json<GithubLook.Look>();
}

export { door, look, start, stop, view };
