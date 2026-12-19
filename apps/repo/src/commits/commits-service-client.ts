// RepoService's upload stream, for a front (githost/githost#286): a file chosen on a repository's
// page, sent before its commit and stored as a pack of its one blob as it arrives (commits-service.ts).
import { formatAuthorization } from "@githost/lib/domain-fetch";
import { fetchDomainStream } from "@githost/lib/domain-fetch-stream";
import { fromHttpErrorResponse } from "@githost/lib/http-error";
import { pathSegment as seg, queryString } from "../client-url.ts";
import { fixedLength } from "../fixed-length.ts";
import type { ReleasesServiceAccess } from "../releases/releases-download-client.ts";
import type { Uploaded } from "./commits.ts";

/**
 * `POST /repos/:repoId/uploads?branch=`: `body`, `size` bytes (0 to 25 MiB), staged for a commit on
 * `branch` (contents:write). 201 {id, blob, size}: a commit's edit names it as `staged: id` within a
 * day. 422 a size past 25 MiB; 400 a body of another length; 402 over the plan.
 */
async function uploadFile(
  access: ReleasesServiceAccess,
  repoId: number,
  branch: string,
  size: number,
  body: ReadableStream<Uint8Array>,
): Promise<Uploaded> {
  const response = await fetchDomainStream(
    access.RepoService,
    "https://repo/repos/" + seg(repoId) + "/uploads" + queryString({ branch }),
    {
      method: "POST",
      headers: {
        ...formatAuthorization(access.token),
        "Content-Length": String(size),
      },
      body: fixedLength(body, size),
    },
  );
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return await response.json<Uploaded>();
}

export type { Uploaded };
export { uploadFile };
