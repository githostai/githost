// Repo's `/github-import` as a front calls it (backend-client): one call each to the repository's object with
// the caller's seal. Repo decides who may.
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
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

export { start, stop, view };
