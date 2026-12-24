// The computers offered to a repository for workflow jobs (ci-computers-ops.ts; githost#463): one call
// to the repository's object each. Callers: web's computer page (offer, withdraw), and the
// repository's Actions settings (list, withdraw), on the person's own seal.
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import { pathSegment as seg } from "../client-url.ts";
import type * as Ci from "./ci.ts";

interface CiComputersRef {
  readonly repoId: number;
}

/** `GET /ci/computers` (an admin): the computers offered to the repository. */
async function listComputers(
  access: CollabAccess,
  ref: CiComputersRef,
): Promise<Ci.Computer[]> {
  return (await callRepo(access, ref.repoId, "GET", "/ci/computers")).json<
    Ci.Computer[]
  >();
}

/**
 * `PUT /ci/computers/:runnerId` (an admin, as a person on their own full credential): offer a
 * computer. 403 for anyone else.
 */
async function offerComputer(
  access: CollabAccess,
  ref: CiComputersRef,
  offer: Ci.ComputerOffer & { readonly runnerId: string },
): Promise<Ci.Computer> {
  const { runnerId, ...body } = offer;
  return (
    await callRepo(
      access,
      ref.repoId,
      "PUT",
      "/ci/computers/" + seg(runnerId),
      body,
    )
  ).json<Ci.Computer>();
}

/** `PUT /ci/computers/:runnerId/name` (S(repo, computer-name), for its owner): what its owner calls it now. */
async function renameComputer(
  access: CollabAccess,
  ref: CiComputersRef,
  runnerId: string,
  name: string,
): Promise<void> {
  await callRepo(
    access,
    ref.repoId,
    "PUT",
    "/ci/computers/" + seg(runnerId) + "/name",
    { name },
  );
}

/** `DELETE /ci/computers/:runnerId` (any admin): take a computer off. */
async function withdrawComputer(
  access: CollabAccess,
  ref: CiComputersRef,
  runnerId: string,
): Promise<void> {
  await callRepo(
    access,
    ref.repoId,
    "DELETE",
    "/ci/computers/" + seg(runnerId),
  );
}

/**
 * `POST /ci/computer-jobs/:jobId/take`, on a computer's runner seal (api's POST /api/runner/ci/take):
 * the job sent to that computer, whole, as githostd runs it. 403 for one sent elsewhere, 409 once over.
 */
async function takeComputerJob(
  access: CollabAccess,
  ref: CiComputersRef,
  jobId: number,
): Promise<unknown> {
  return (
    await callRepo(
      access,
      ref.repoId,
      "POST",
      "/ci/computer-jobs/" + String(jobId) + "/take",
    )
  ).json<unknown>();
}

export type { CiComputersRef as Ref };
export {
  listComputers as list,
  offerComputer as offer,
  renameComputer as rename,
  takeComputerJob as take,
  withdrawComputer as withdraw,
};
