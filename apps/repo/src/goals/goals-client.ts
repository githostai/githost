// The goals aspect's typed client (backend-client): one call to `r<repoId>`, on issues-client.ts's callRepo.
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type * as Goals from "./goals.ts";

/** `POST /goals`: auth tells which issue here is an agent's goal, or that none is any more (auth `goal/issue`). */
async function tell(
  access: CollabAccess,
  repoId: number,
  body: Goals.Told,
): Promise<Goals.Kept> {
  return (
    await callRepo(access, repoId, "POST", "/goals", body)
  ).json<Goals.Kept>();
}

export { tell };
