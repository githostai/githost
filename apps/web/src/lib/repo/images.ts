// Images in what people write on a repository (githost/githost#482): the upload a comment box sends,
// the image a page shows, and taking one back, through repo's images aspect. An image's address is
// `/<owner>/<repo>/images/<id>`, and every read is checked against the reader's access at that
// moment: a refusal answers exactly as a missing image does, and no shared cache ever holds one.
//
// Bounds, in subrequests: the repository (2), then one call to RepoService or the repository's
// object. RepoService's own calls are its own (images-routes.ts: an upload 3, a read 2).
import { failureLine } from "@githost/lib/failure-line";
import { HttpError } from "@githost/lib/http-error";
import * as ImagesClient from "@githost/repo/images-client";
import {
  downloadImage,
  uploadImage,
} from "@githost/repo/images-service-client";
import type { ImageType } from "@githost/lib/image-type";
import { RAW_CSP, bodyOf } from "../code/shape";
import { unavailableSvg } from "../image-proxy/serve";
import type { Services } from "../services/request";
import { readRepo } from "./read";

/** What an upload answers: where the image is, and the Markdown that shows it. */
export interface Uploaded {
  readonly id: string;
  /** The image's address on this instance, absolute, so the body reads the same anywhere. */
  readonly url: string;
  /** `![alt](url)`: the alt given, or a placeholder that reads as missing. */
  readonly markdown: string;
  readonly bytes: number;
  readonly type: ImageType;
}

/** What a body without a description says in its place, so the gap reads as one. */
export const NO_ALT = "Describe this image";

/** The address of image `id` in repository `fullName` (`owner/name`). */
export function imageUrl(origin: string, fullName: string, id: string): string {
  return origin + "/" + fullName + "/images/" + id;
}

/**
 * `![alt](url)`, the alt on one line with Markdown's own brackets and backslashes escaped, so the
 * sentence shows as written and can't end the image early.
 */
export function imageMarkdown(alt: string, url: string): string {
  const said = alt.replace(/\s+/g, " ").trim();
  const text = (said === "" ? NO_ALT : said).replace(
    /[\\[\]]/g,
    (c) => "\\" + c,
  );
  return "![" + text + "](" + url + ")";
}

/** A refusal as `{message}`, in words a comment box can show. */
export const said = (status: number, message: string): Response =>
  Response.json({ message }, { status });

/**
 * The upload, streamed through RepoService to storage as the signed-in person: 201 with Uploaded.
 * The refusals are RepoService's (413, 415, 429, 404 where they can't comment), said as words.
 */
export async function uploadFrom(
  s: Services,
  handle: string,
  origin: string,
  request: Request,
  alt: string,
): Promise<Response> {
  const length = request.headers.get("Content-Length");
  const { body } = request;
  if (length === null || !/^\d{1,9}$/.test(length) || body === null)
    return said(411, "Its size didn't come with it.");
  try {
    const repo = await readRepo(s, handle);
    if (repo.moved)
      return said(409, "The repository has moved. Open it again.");
    const e = await s.env();
    const image = await s.withSeal((on) => {
      if (on === null)
        throw new HttpError({
          status: 401,
          message: "You're signed out. Sign in in another tab, then try again.",
        });
      s.budget.spend("repo upload image");
      return uploadImage(
        { RepoService: e.RepoService, token: on },
        repo.repoId,
        Number(length),
        body,
      );
    });
    const url = imageUrl(
      origin,
      repo.detail.full_name ?? handle,
      image.imageId,
    );
    const answer: Uploaded = {
      id: image.imageId,
      url,
      markdown: imageMarkdown(alt, url),
      bytes: image.bytes,
      type: image.type,
    };
    return Response.json(answer, { status: 201 });
  } catch (e) {
    if (e instanceof HttpError && e.status < 500)
      return said(e.status, uploadWords(e));
    console.error(failureLine("images: upload failed", e));
    return said(502, "It didn't upload. Try again.");
  }
}

function uploadWords(e: HttpError): string {
  switch (e.status) {
    case 404:
      return "You can't add images here.";
    case 413:
      return "An image can be at most 10 MB.";
    case 415:
      return "An image has to be a PNG, JPEG, GIF or WebP.";
    default:
      return e.message;
  }
}

/**
 * The answer for an image that's missing, deleted, or not the reader's to see, all alike: a 404
 * whose body is the outlined "Image unavailable" box, the one an outside image the proxy refuses
 * draws, so a comment shows it in the image's place (a browser draws an image's body whatever its
 * status) and the sentence stays as the img's alt. It says nothing a 404 doesn't: "unavailable",
 * never "deleted", since telling those apart would say which images a repository holds.
 */
export function missingImage(): Response {
  return new Response(unavailableSvg("Image unavailable"), {
    status: 404,
    headers: {
      "content-type": "image/svg+xml",
      "x-content-type-options": "nosniff",
      "content-security-policy": RAW_CSP,
      "cross-origin-resource-policy": "same-origin",
      "cache-control": "no-store",
    },
  });
}

/** imageResponse, with every refusal (401, 403, 404) answered as missingImage. */
export async function imageOrMissing(
  s: Services,
  handle: string,
  id: string,
  ifNoneMatch: string | null,
): Promise<Response> {
  try {
    return await imageResponse(s, handle, id, ifNoneMatch);
  } catch (e) {
    if (e instanceof HttpError && [401, 403, 404].includes(e.status))
      return missingImage();
    throw e;
  }
}

/**
 * Image `id`'s bytes for whoever is asking, as nothing that can run: its type sniffed when it was
 * stored, `nosniff`, a sandboxing CSP, same-origin only, and kept by no shared cache. The browser
 * asks again each time (a 304 by its ETag), so losing access takes effect on the next view.
 */
export async function imageResponse(
  s: Services,
  handle: string,
  id: string,
  ifNoneMatch: string | null,
): Promise<Response> {
  const repo = await readRepo(s, handle);
  if (repo.moved)
    return new Response(null, {
      status: 301,
      headers: { location: "/" + repo.fullName + "/images/" + id },
    });
  const e = await s.env();
  s.budget.spend("repo image");
  const answer = await downloadImage(
    { RepoService: e.RepoService, token: await s.claim("repo", "collab") },
    repo.repoId,
    id,
    ifNoneMatch ?? undefined,
  );
  const etag = answer.headers.get("ETag");
  const headers: Record<string, string> = {
    "x-content-type-options": "nosniff",
    "content-security-policy": RAW_CSP,
    "cross-origin-resource-policy": "same-origin",
    "cache-control": "private, no-cache",
    vary: "Cookie, Authorization",
    ...(etag === null ? {} : { etag }),
  };
  // R2 found the ETag unchanged and read no bytes. No content-type: a 304's headers replace the
  // browser's stored ones, and the stored image keeps its own.
  if (answer.status === 304)
    return new Response(null, { status: 304, headers });
  return new Response(answer.body === null ? null : bodyOf(answer.body), {
    headers: {
      ...headers,
      "content-type":
        answer.headers.get("Content-Type") ?? "application/octet-stream",
      "content-length": answer.headers.get("Content-Length") ?? "",
    },
  });
}

/** Image `id` deleted for good, as the signed-in person: its uploader, or someone who may triage. */
export async function deleteFrom(
  s: Services,
  handle: string,
  id: string,
): Promise<Response> {
  try {
    const repo = await readRepo(s, handle);
    if (repo.moved)
      return said(409, "The repository has moved. Open it again.");
    const e = await s.env();
    await s.withSeal((on) => {
      if (on === null)
        throw new HttpError({
          status: 401,
          message: "You're signed out. Sign in in another tab, then try again.",
        });
      s.budget.spend("repo delete image");
      return ImagesClient.deleteImage(
        { RepoDomain: e.RepoDomain, token: on },
        repo.repoId,
        id,
      );
    });
    return new Response(null, { status: 204 });
  } catch (e) {
    if (e instanceof HttpError && e.status < 500)
      return said(
        e.status,
        e.status === 403
          ? "Only whoever added the image, or someone who can triage here, can delete it."
          : e.status === 404
            ? "The image is gone already."
            : e.message,
      );
    console.error(failureLine("images: delete failed", e));
    return said(502, "It wasn't deleted. Try again.");
  }
}
