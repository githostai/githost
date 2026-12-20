// Repo's `/code/index` as a front calls it: one call to the repository's object with the caller's seal.
// Repo decides who may.
import type { CodeActions } from "@githost/engine/contract";
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";

/** Build the code index again from nothing. → what it holds now. */
const rebuild = async (
  access: CollabAccess,
  repoId: number,
): Promise<CodeActions["searchIndex"]["answer"]> =>
  (await callRepo(access, repoId, "POST", "/code/index/rebuild")).json<
    CodeActions["searchIndex"]["answer"]
  >();

export { rebuild };
