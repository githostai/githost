// RepoService's image streams (backend-service), on the caller's credential: the bytes go between
// the caller and R2 here, never through the Repo object, which holds the rows and decides. As release
// files' (releases-service.ts), RepoService proves itself to its own object with its own claim,
// S(repo, "images"): on the caller's seal for the reserve and the download, so the object's can()
// decides as for the caller; for the uploader's id for the complete and the abort.
//
// An upload's type is read from its first bytes before anything is reserved or stored, so a file
// that isn't an image never reaches R2 or anyone's storage, whatever the client called it.
//
// Bounds: the upload, 3 subrequests (the object's reserve, R2's put, the object's complete, or its
// abort in the complete's place); the download, 2 (the object's check, R2's get). A refusal makes
// fewer. Memory: the upload holds its first chunks until SNIFF_BYTES, then streams.
import { failureLine } from "@githost/lib/failure-line";
import type { R2Object, R2ObjectBody } from "@cloudflare/workers-types";
import {
  getAuthClaims,
  importIssuerKeys,
  type ServiceSub,
} from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import { SNIFF_BYTES, sniffType } from "@githost/lib/image-type";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import * as Parse from "../issues/issues-parse.ts";
import {
  actingOf,
  bearerOf,
  objectAccess,
} from "../releases/releases-service.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import * as ImagesClient from "./images-client.ts";
import { imageIdOf } from "./images-http.ts";
import { IMAGES_SERVICE_ROUTES } from "./images-routes.ts";
import { MAX_IMAGE_BYTES } from "./images.ts";

const PURPOSE = "images";

/** `/repos/:repoId/images…` in repo's service scope. */
async function routeImagesService(routing: Routing<Env>): Promise<Response> {
  const { env, request, url } = routing;
  const { route, params } = matchRoute(
    IMAGES_SERVICE_ROUTES,
    request.method,
    url.pathname,
  );
  const keys = await importIssuerKeys(
    env.PRINCIPAL_PUBLIC_KEYS,
    env.SERVICE_PUBLIC_KEYS,
  );
  const opened = await getAuthClaims(request, { keys, self: "repo" });
  requireAccepted(route, opened);
  const acting = actingOf(opened, bearerOf(request), PURPOSE);
  const repoId = Parse.numberParam(params, "repoId");
  if (route.method === "POST")
    return await uploadImage(env, request, acting, repoId);
  return await downloadImage(
    env,
    acting,
    repoId,
    imageIdOf(params),
    request.headers.get("If-None-Match"),
  );
}

/** Whether `path` is one of RepoService's image streams. */
function isImagesServicePath(path: string): boolean {
  return /^\/repos\/\d+\/images(\/|$)/.test(path);
}

/**
 * The first chunks of `body` until at least SNIFF_BYTES have come (or it ends), joined, and a stream
 * of the whole body: those bytes again, then the rest as it comes.
 */
async function peek(body: ReadableStream<Uint8Array>): Promise<{
  readonly head: Uint8Array;
  readonly whole: ReadableStream<Uint8Array>;
}> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let seen = 0;
  let done = false;
  while (seen < SNIFF_BYTES) {
    const r = await reader.read();
    if (r.done) {
      done = true;
      break;
    }
    chunks.push(r.value);
    seen += r.value.byteLength;
  }
  const head = new Uint8Array(seen);
  let at = 0;
  for (const c of chunks) {
    head.set(c, at);
    at += c.byteLength;
  }
  const whole = new ReadableStream<Uint8Array>({
    start(controller) {
      if (seen > 0) controller.enqueue(head);
      if (done) controller.close();
    },
    async pull(controller) {
      const r = await reader.read();
      if (r.done) controller.close();
      else controller.enqueue(r.value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
  return { head, whole };
}

function shortBody(bytes: number): never {
  throw new HttpError({
    status: 400,
    type: "contract",
    message:
      "the body isn't the " + String(bytes) + " bytes Content-Length says",
  });
}

/**
 * Read the type from the first bytes, reserve at the object, stream the body to R2 as it arrives
 * (exactly Content-Length bytes), then complete with the size R2 stored. 411 without a length; 413
 * past MAX_IMAGE_BYTES; 415 a file that isn't a PNG, JPEG, GIF or WebP; 400 a body of another length.
 */
async function uploadImage(
  env: Env,
  request: Request,
  acting: ServiceSub,
  repoId: number,
): Promise<Response> {
  const length = request.headers.get("Content-Length");
  const body = request.body;
  if (length === null || body === null)
    throw new HttpError({
      status: 411,
      type: "length-required",
      message: "Content-Length is required",
    });
  const bytes = /^\d{1,13}$/.test(length) ? Number(length) : NaN;
  if (!Number.isSafeInteger(bytes) || bytes < 1)
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "Content-Length must be a number of bytes",
    });
  if (bytes > MAX_IMAGE_BYTES)
    throw new HttpError({
      status: 413,
      type: "too-large",
      message: "an image is at most 10 MiB",
    });
  const { head, whole } = await peek(body);
  const type =
    sniffType(head) ??
    (() => {
      throw new HttpError({
        status: 415,
        type: "unsupported-type",
        message: "an image is a PNG, JPEG, GIF or WebP",
      });
    })();
  const reserved = await ImagesClient.reserveImage(
    await objectAccess(env, acting),
    repoId,
    { type, bytes },
  );
  const uploader = {
    kind: "service",
    purpose: PURPOSE,
    for: reserved.image.uploader.accountId,
  } as const;
  const { readable, writable } = new FixedLengthStream(bytes);
  let received = 0;
  const counted = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      received += chunk.byteLength;
      controller.enqueue(chunk);
    },
  });
  const piped = whole
    .pipeThrough(counted)
    .pipeTo(writable)
    .then(
      () => received === bytes,
      () => false,
    );
  // A failed upload is removed at once, its bytes uncounted, within the route's 3 calls: reserve,
  // put, and this in place of the complete. The reserve's expiry removes it later all the same.
  const abort = async (): Promise<void> => {
    await ImagesClient.abortImage(
      await objectAccess(env, uploader),
      repoId,
      reserved.image.imageId,
    ).catch((error: unknown) => {
      console.error(
        failureLine("abort after a failed image upload failed", error),
      );
    });
  };
  let stored: R2Object;
  try {
    stored = await env.packs.put(reserved.key, readable, {
      httpMetadata: { contentType: type },
    });
  } catch (error) {
    await abort();
    if (!(await piped)) return shortBody(bytes);
    throw error;
  }
  if (!(await piped)) {
    await abort();
    return shortBody(bytes);
  }
  const image = await ImagesClient.completeImage(
    await objectAccess(env, uploader),
    repoId,
    reserved.image.imageId,
    { bytes: stored.size },
  );
  return new Response(JSON.stringify(image), {
    status: 201,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * Check at the object, then stream R2's bytes back with the image's own type: a 304 with no body
 * when `ifNoneMatch` names the stored ETag, R2 then reading none of the bytes.
 */
async function downloadImage(
  env: Env,
  acting: ServiceSub,
  repoId: number,
  imageId: string,
  ifNoneMatch: string | null,
): Promise<Response> {
  const d = await ImagesClient.startDownload(
    await objectAccess(env, acting),
    repoId,
    imageId,
  );
  const object: R2Object | R2ObjectBody | null = await env.packs.get(d.key, {
    onlyIf: new Headers(
      ifNoneMatch === null ? {} : { "If-None-Match": ifNoneMatch },
    ),
  });
  if (object === null)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Image not found",
    });
  if (!("body" in object))
    return new Response(null, {
      status: 304,
      headers: { ETag: object.httpEtag, "X-Content-Type-Options": "nosniff" },
    });
  return new Response(object.body, {
    headers: {
      "Content-Type": d.type,
      "Content-Length": String(object.size),
      ETag: object.httpEtag,
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export { isImagesServicePath, routeImagesService };
