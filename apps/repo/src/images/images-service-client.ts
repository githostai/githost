// RepoService's image streams, as a typed client (backend-client): an upload streamed in and a
// download streamed back, on the caller's claim (a front's S(front, collab), or a principal's seal).
// Server-only: it streams bodies.
import type { Response as WorkersResponse } from "@cloudflare/workers-types";
import { formatAuthorization } from "@githost/lib/domain-fetch";
import { fetchDomainStream } from "@githost/lib/domain-fetch-stream";
import { fromHttpErrorResponse } from "@githost/lib/http-error";
import { pathSegment as seg } from "../client-url.ts";
import { fixedLength } from "../fixed-length.ts";
import type { ReleasesServiceAccess as ImagesServiceAccess } from "../releases/releases-download-client.ts";
import type * as Images from "./images.ts";

/**
 * `POST /repos/:repoId/images`: upload an image, `body` its `bytes` bytes, streamed through to R2
 * (issues:write or pulls:write). 201 with the `uploaded` image. 413 past 10 MiB; 415 not a PNG,
 * JPEG, GIF or WebP by its first bytes; 429 past the uploader's daily cap; 400 a body of another
 * length; 404 where the caller can't read the repository.
 */
async function uploadImage(
  access: ImagesServiceAccess,
  repoId: number,
  bytes: number,
  body: ReadableStream<Uint8Array>,
): Promise<Images.Val> {
  const response = await fetchDomainStream(
    access.RepoService,
    "https://repo/repos/" + seg(repoId) + "/images",
    {
      method: "POST",
      headers: {
        ...formatAuthorization(access.token),
        "Content-Length": String(bytes),
      },
      body: fixedLength(body, bytes),
    },
  );
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return await response.json<Images.Val>();
}

/**
 * `GET /repos/:repoId/images/:id`: an image's bytes, as RepoService answers them, with its type,
 * length and ETag; a bodiless 304 when `ifNoneMatch` names that ETag still. 404 for no such image
 * and for every refusal, which the 304 never skips.
 */
async function downloadImage(
  access: ImagesServiceAccess,
  repoId: number,
  imageId: string,
  ifNoneMatch?: string | undefined,
): Promise<WorkersResponse> {
  const response = await fetchDomainStream(
    access.RepoService,
    "https://repo/repos/" + seg(repoId) + "/images/" + seg(imageId),
    {
      method: "GET",
      headers: {
        ...formatAuthorization(access.token),
        ...(ifNoneMatch === undefined ? {} : { "If-None-Match": ifNoneMatch }),
      },
    },
  );
  if (!response.ok && response.status !== 304)
    throw await fromHttpErrorResponse(response);
  return response;
}

export type { ImagesServiceAccess };
export { uploadImage, downloadImage };
