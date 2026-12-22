// The templates aspect's typed client (backend-client): one call to `r<repoId>` each. A non-2xx answer
// is thrown as the HttpError it carries.
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type * as Templates from "./templates.ts";

/**
 * `POST /template/start` in `repoId`: try its template again, from the branches as they are now. What
 * it says of itself then; null when it has branches already.
 */
async function tryAgain(
  access: CollabAccess,
  repoId: number,
): Promise<Templates.Starting | null> {
  const answer = await callRepo(access, repoId, "POST", "/template/start");
  return (await answer.json<{ starting: Templates.Starting | null }>())
    .starting;
}

/** `DELETE /template/start` in `repoId`: start empty instead. */
async function startEmpty(access: CollabAccess, repoId: number): Promise<void> {
  await callRepo(access, repoId, "DELETE", "/template/start");
}

export { startEmpty, tryAgain };
